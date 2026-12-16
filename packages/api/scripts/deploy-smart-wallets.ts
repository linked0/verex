// verex — deploy the smart-wallets contracts on the local Sepolia fork and record them in
// ChainConfig (docs/tasks/details/dec-02-smart-wallets-spec.md, WP8 as amended by §8 items 2,
// 7, 8, 10 and §8b items 22, 27).
//
// What it does, in order (every step checks the chain first and skips what is already done,
// so a second run sends nothing):
//   1. Fork guard (T16): loopback RPC, eth_chainId 0xaa36a7, web3_clientVersion anvil/*.
//   2. Exchange B (VerexCTFExchange), SafeApprovals and VerexSafeFactory F, by
//      `forge script script/DeploySmartWallets.s.sol`, dry run first, then --broadcast, with
//      VEREX_DEPLOYER_KEY only (passed in forge's environment, never on argv). The script also
//      sends B.setSafeFactory(F), B.addAdmin(operator), B.addOperator(operator).
//      → ChainConfig.exchange1271Addr / safeFactoryAddr / safeApprovalsAddr, written at once.
//      Safe factory (Wave 2F): a Safe's address is CREATE2(F, owner), so a fresh deploy (no
//      live B in ChainConfig, e.g. after a db:reset) keeps the F that A.getSafeFactory() already
//      names when it has code and the deployer is its admin() (forge's SAFE_FACTORY_ADDR mode;
//      owners keep their Safe addresses, and Safes F made earlier are listed for re-approval).
//      A keepable F is always kept, even with --new-factory. A non-zero factory it can't keep is
//      refused, and so is any later re-pointing of A, unless --new-factory is passed: only then
//      is a new F deployed in its place. No factory on A → a new F, as before.
//   3. The three operator-only transactions, A.setSafeFactory(F), jUSD.approve(B, 100,000 jUSD)
//      and CTF.setApprovalForAll(B, true) (seed.ts's amounts), each simulated, then sent by
//      anvil_impersonateAccount(operator) + eth_sendTransaction + anvil_stopImpersonatingAccount.
//      No operator signature ever exists, so nothing can be replayed on real Sepolia (§8b 22).
//   4. VerexPaymaster P with a 10 ETH EntryPoint deposit, by
//      `FOUNDRY_PROFILE=aa forge script script-aa/DeployPaymaster.s.sol` (dry run, then
//      --broadcast), VEREX_DEPLOYER_KEY again; PAYMASTER_SIGNER_ADDR is derived from
//      VEREX_PAYMASTER_SIGNER_KEY. → ChainConfig.paymasterAddr.
//   5. registerToken(yes, no, conditionId) on B for every Market row not yet registered,
//      signed by the deployer (B's admin), through @verex/sdk. AlreadyRegistered is ignored.
//   6. Verification by eth_call (WP8's test list), /config and /markets, and a summary.
// ChainConfig.activeExchange is never touched (set-active-exchange.ts flips it), and the row is
// only ever updated, never created or deleted.
//
// Before its first send the run checks: no ChainJob is PENDING or RUNNING, the operator's
// pending nonce equals its latest nonce, the operator is A's admin, and the deployer has gas
// (run `pnpm fund:local` if not). Imports nothing from src/ (§8 item 7) and never reads
// VEREX_OPERATOR_KEY.
//
// Usage (from packages/api):
//   pnpm exec tsx scripts/deploy-smart-wallets.ts                # deploy, or resume, then verify
//   pnpm exec tsx scripts/deploy-smart-wallets.ts --verify-only  # sends nothing
//   pnpm exec tsx scripts/deploy-smart-wallets.ts --dry-run      # the same decisions and refusals, forge
//                                                                # simulations, and the operator txs a real
//                                                                # run would send; sends nothing
//   pnpm exec tsx scripts/deploy-smart-wallets.ts --redeploy-b   # §8 item 10, see below
//   pnpm exec tsx scripts/deploy-smart-wallets.ts --self-test    # offline tests of the pure decisions
//   options: --api <url> (default http://127.0.0.1:4000, read only); --new-factory (see step 2)
// Exit codes: 0 every check passed; 1 refused, failed, or a check failed; 3 no check failed but
// some are PENDING, i.e. not passed: /config does not send exchanges/safeFactory/activeExchange
// yet (WP9b wiring not live; spec §8 item 7 makes these WP8's checks). Re-run --verify-only.
//
// --redeploy-b keeps F (so every owner keeps their Safe address), deploys a new B and a new
// SafeApprovals(jusd, ctf, A, newB), points F at it, wires newB, approves newB as the operator,
// registers every market on newB and records newB + the new SafeApprovals. Refused while
// activeExchange is erc1271. Existing Safes still approve only the old B: the script lists each
// one with the MultiSend SafeTx (and its EIP-712 digest) its owner must sign; the owner's
// signature goes through POST /relayer/safe/exec {purpose:"approve"} (WP12). After any future
// db:reset, run this script again (spec §6).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  formatEther,
  formatUnits,
  getAddress,
  hashTypedData,
  http,
  maxUint256,
  parseAbi,
  parseAbiItem,
  parseEther,
  parseUnits,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  CTFExchangeAbi,
  ENTRY_POINT_07,
  MULTISEND_CALL_ONLY_130,
  SAFE_FALLBACK_130,
  SAFE_L2_130,
  SafeAbi,
  VerexSafeFactoryAbi,
  buildSafeTx,
  encodeMultiSend,
  exchange as exchangeSdk,
  isSameAddress,
  safeTxTypedData,
} from "@verex/sdk";
import {
  DEFAULT_FORK_RPC,
  FORK_CHAIN_ID,
  REPO_ROOT,
  apiForkProblem,
  assertLocalFork,
  forkRpc,
  isPrivateKeyHex,
  readEnv,
} from "./lib/fork-guard";

const CONTRACTS_DIR = resolve(REPO_ROOT, "packages/contracts");
const SNAPSHOT_PATH = resolve(REPO_ROOT, "docs/tasks/details/smart-wallets-maps/wp0-markets-snapshot.json");
const DEFAULT_API = "http://127.0.0.1:4000";

/// seed.ts OPERATOR_JUSD_BUFFER: the operator's jUSD approval to an exchange (MM bids pull it).
const OPERATOR_JUSD_APPROVAL = parseUnits("100000", 6);
const PAYMASTER_DEPOSIT = parseEther("10");
/// DeployPaymaster.s.sol needs > 10 ETH; the rest is gas for the deploys and registrations.
const DEPLOYER_MIN_WITH_PAYMASTER = parseEther("10.2");
const DEPLOYER_MIN = parseEther("0.1");
const OPERATOR_MIN_GAS = parseEther("0.01");

const ERC20_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const ERC1155_ABI = parseAbi([
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
]);
const SAFE_APPROVALS_ABI = parseAbi([
  "function jusd() view returns (address)",
  "function ctf() view returns (address)",
  "function exA() view returns (address)",
  "function exB() view returns (address)",
]);
const PAYMASTER_ABI = parseAbi([
  "function verifyingSigner() view returns (address)",
  "function entryPoint() view returns (address)",
  "function owner() view returns (address)",
]);
const ENTRY_POINT_ABI = parseAbi(["function balanceOf(address account) view returns (uint256)"]);
const PROXY_CREATION = parseAbiItem("event ProxyCreation(address proxy, address owner)");

// ── CLI ─────────────────────────────────────────────────────────────────────

interface Args {
  redeployB: boolean;
  verifyOnly: boolean;
  dryRun: boolean;
  /// Allow a new VerexSafeFactory to replace a non-zero A.getSafeFactory() (Wave 2F).
  newFactory: boolean;
  api: string;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { redeployB: false, verifyOnly: false, dryRun: false, newFactory: false, api: DEFAULT_API };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "--redeploy-b") a.redeployB = true;
    else if (x === "--verify-only") a.verifyOnly = true;
    else if (x === "--dry-run") a.dryRun = true;
    else if (x === "--new-factory") a.newFactory = true;
    else if (x === "--api") a.api = argv[++i] ?? "";
    else if (x === "--help" || x === "-h") {
      console.log("usage: tsx scripts/deploy-smart-wallets.ts [--dry-run] [--verify-only | --redeploy-b | --new-factory] [--api http://127.0.0.1:4000] | --self-test");
      process.exit(0);
    } else throw new Error(`unknown argument ${x}`);
  }
  if (a.redeployB && a.verifyOnly) throw new Error("--redeploy-b and --verify-only don't go together");
  if (a.dryRun && a.verifyOnly) throw new Error("--dry-run and --verify-only don't go together");
  if (a.newFactory && (a.verifyOnly || a.redeployB)) throw new Error("--new-factory goes only with a deploy or a resume (not with --verify-only or --redeploy-b, which keeps F)");
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(a.api)) throw new Error("--api must be a loopback URL");
  a.api = a.api.replace(/\/$/, "");
  return a;
}

// ── Output helpers ──────────────────────────────────────────────────────────

const log = (m = "") => console.log(m);
const step = (m: string) => console.log(`\n▶ ${m}`);
/// The key values this run holds, for redacting forge output and the final error message.
const SECRETS: string[] = [];

function errMsg(e: unknown): string {
  if (e instanceof BaseError) return e.shortMessage || e.message;
  return e instanceof Error ? e.message : String(e);
}

function revertName(e: unknown): string | undefined {
  if (!(e instanceof BaseError)) return undefined;
  const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
  if (!(r instanceof ContractFunctionRevertedError)) return undefined;
  return r.data?.errorName ?? r.reason ?? undefined;
}

/// Replaces every occurrence of each secret (hex without 0x, any case, and its decimal form, as
/// a forge trace would print a uint256) before any forge output is shown.
function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    const hex = s.replace(/^0x/i, "");
    if (hex.length < 32) continue;
    out = out.replace(new RegExp(hex, "gi"), "<redacted>");
    out = out.split(BigInt(`0x${hex}`).toString(10)).join("<redacted>");
  }
  return out;
}

// ── Context ─────────────────────────────────────────────────────────────────

type ChainConfigRow = NonNullable<Awaited<ReturnType<PrismaClient["chainConfig"]["findUnique"]>>>;
type AddrField = "exchange1271Addr" | "safeFactoryAddr" | "safeApprovalsAddr" | "paymasterAddr";

function makeClients(rpcUrl: string, deployerKey: `0x${string}`) {
  // A chain object of our own, so nothing can ever fall back to a public Sepolia RPC.
  const chain = defineChain({
    id: FORK_CHAIN_ID,
    name: "Sepolia fork (anvil)",
    nativeCurrency: { name: "SepoliaETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const transport = http(rpcUrl);
  return {
    pc: createPublicClient({ chain, transport }),
    /// No account: only for the operator's eth_sendTransaction while impersonated.
    rpcWallet: createWalletClient({ chain, transport }),
    test: createTestClient({ chain, mode: "anvil", transport }),
    deployerWallet: createWalletClient({ account: privateKeyToAccount(deployerKey), chain, transport }),
  };
}

type Clients = ReturnType<typeof makeClients>;

interface Ctx extends Clients {
  args: Args;
  rpcUrl: string;
  prisma: PrismaClient;
  cfg: ChainConfigRow;
  A: Address;
  jusd: Address;
  ctf: Address;
  operator: Address;
  deployer: Address;
  paymasterSigner: Address;
  /// Key values, held only to pass to forge and to redact its output. Never printed.
  deployerKey: `0x${string}`;
  secrets: string[];
  sent: { forge: number; operator: number; register: number; configWrites: number };
  preflightDone: boolean;
}

async function hasCode(ctx: Ctx, a: string | null | undefined): Promise<boolean> {
  if (!a) return false;
  const code = await ctx.pc.getCode({ address: getAddress(a) });
  return !!code && code !== "0x";
}

async function refreshConfig(ctx: Ctx) {
  const row = await ctx.prisma.chainConfig.findUnique({ where: { id: 1 } });
  if (!row) throw new Error("ChainConfig row 1 disappeared");
  ctx.cfg = row;
}

/// Updates only the given address columns, checksummed, and only when they differ.
async function writeConfig(ctx: Ctx, data: Partial<Record<AddrField, Address>>) {
  const changes: Partial<Record<AddrField, string>> = {};
  for (const [k, v] of Object.entries(data) as [AddrField, Address][]) {
    const want = getAddress(v);
    if (ctx.cfg[k] !== want) changes[k] = want;
  }
  if (Object.keys(changes).length === 0) return;
  await ctx.prisma.chainConfig.update({ where: { id: 1 }, data: changes });
  ctx.sent.configWrites++;
  await refreshConfig(ctx);
  for (const [k, v] of Object.entries(changes)) log(`  ✓ ChainConfig.${k} = ${v}`);
}

// ── Preflight (once, before the first send) ─────────────────────────────────

async function preflight(ctx: Ctx, needDeployerEth: bigint) {
  if (ctx.preflightDone) return;
  step("preflight (before the first send)");
  const busy = await ctx.prisma.chainJob.groupBy({
    by: ["type", "status"],
    where: { status: { in: ["PENDING", "RUNNING"] } },
    _count: true,
  });
  if (busy.length > 0) {
    const list = busy.map((b) => `${b.type}/${b.status}×${b._count}`).join(", ");
    throw new Error(`ChainJob queue is busy (${list}) — wait until it is idle, then re-run`);
  }
  log("  ✓ no ChainJob PENDING or RUNNING");
  await assertOperatorIdle(ctx);
  log("  ✓ operator pending nonce == latest nonce");
  const isAdmin = await ctx.pc.readContract({ address: ctx.A, abi: CTFExchangeAbi, functionName: "isAdmin", args: [ctx.operator] });
  if (!isAdmin) throw new Error(`operator ${ctx.operator} is not exchange A's admin`);
  log("  ✓ operator is exchange A's admin");
  const opBal = await ctx.pc.getBalance({ address: ctx.operator });
  if (opBal < OPERATOR_MIN_GAS) throw new Error(`operator has ${formatEther(opBal)} ETH, too little gas for its impersonated sends`);
  const depBal = await ctx.pc.getBalance({ address: ctx.deployer });
  if (depBal < needDeployerEth) {
    throw new Error(`deployer ${ctx.deployer} has ${formatEther(depBal)} ETH, needs ${formatEther(needDeployerEth)} — run \`pnpm fund:local\` from the repo root`);
  }
  log(`  ✓ deployer ${ctx.deployer} has ${formatEther(depBal)} ETH`);
  ctx.preflightDone = true;
}

async function assertOperatorIdle(ctx: Ctx): Promise<number> {
  const latest = await ctx.pc.getTransactionCount({ address: ctx.operator, blockTag: "latest" });
  const pending = await ctx.pc.getTransactionCount({ address: ctx.operator, blockTag: "pending" });
  if (pending !== latest) throw new Error(`operator has ${pending - latest} pending transaction(s) (the worker is sending) — re-run when it is idle`);
  return pending;
}

// ── forge ───────────────────────────────────────────────────────────────────

/// forge's environment: a short allowlist from ours, plus exactly the names the script reads.
/// Shell FOUNDRY_* variables are dropped (a stray FOUNDRY_PROFILE would change the build), and
/// VEREX_OPERATOR_KEY can't be in it: it is not in the allowlist and this process never reads it.
function forgeEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NO_COLOR: "1" };
  for (const k of ["PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "LANG", "LC_ALL", "SHELL"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  Object.assign(env, extra);
  if ("VEREX_OPERATOR_KEY" in env) throw new Error("refusing to pass VEREX_OPERATOR_KEY to forge");
  return env;
}

function runForge(
  ctx: Ctx,
  o: { title: string; script: string; profile?: "aa"; broadcast: boolean; env: Record<string, string> },
): string {
  const args = ["script", o.script, "--rpc-url", ctx.rpcUrl];
  if (o.broadcast) args.push("--broadcast", "--slow");
  const env = forgeEnv(o.profile ? { ...o.env, FOUNDRY_PROFILE: o.profile } : o.env);
  log(`  $ ${o.profile ? `FOUNDRY_PROFILE=${o.profile} ` : ""}forge ${args.join(" ")}`);
  log(`    env: ${Object.keys(o.env).join(", ")}${o.profile ? ", FOUNDRY_PROFILE" : ""} (names only)`);
  const r = spawnSync("forge", args, {
    cwd: CONTRACTS_DIR,
    env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: 20 * 60_000,
  });
  const out = redact(`${r.stdout ?? ""}\n${r.stderr ?? ""}`, ctx.secrets);
  const done = o.broadcast ? /ONCHAIN EXECUTION COMPLETE & SUCCESSFUL/.test(out) : /Script ran successfully/.test(out);
  if (r.status !== 0 || !done) {
    console.error(out.split("\n").slice(-60).join("\n"));
    throw new Error(`${o.title}: forge ${r.error ? r.error.message : `exited ${r.status}`}${done ? "" : " without a success line"}`);
  }
  // Show the script's console.log block only.
  const logs = /== Logs ==\n([\s\S]*?)(?:\n\s*\n|\n==|$)/.exec(out)?.[1];
  if (logs) for (const line of logs.split("\n")) log(`    | ${line.trim()}`);
  log(`  ✓ ${o.title}: ${o.broadcast ? "broadcast complete" : "dry run ok"}`);
  return out;
}

function labelOf(out: string, name: string): Address {
  const m = new RegExp(`^\\s*${name}:\\s*(0x[0-9a-fA-F]{40})\\s*$`, "m").exec(out);
  if (!m) throw new Error(`forge output has no '${name}: 0x…' line`);
  return getAddress(m[1]);
}

// ── Safe factory on a fresh deploy (Wave 2F) ────────────────────────────────

/// `new.replaces`: the non-zero factory on A that --new-factory replaces (A is re-pointed, and
/// owners' Safe addresses on A change). `reuse.ignoredNewFactory`: --new-factory was passed but
/// A's F is keepable, so it is kept anyway.
type FactoryChoice =
  | { mode: "new"; replaces?: Address }
  | { mode: "reuse"; F: Address; ignoredNewFactory?: boolean }
  | { mode: "refuse"; reason: string };

/// Why A's non-zero factory can't be kept, or null when it can (code, and admin() == deployer).
function unkeepableFactory(o: { hasCode: boolean; admin: Address | null; deployer: Address }): string | null {
  if (!o.hasCode) return "has no code";
  if (!o.admin) return "is not a VerexSafeFactory (admin() did not answer)";
  if (!isSameAddress(o.admin, o.deployer)) return `has admin ${o.admin}, not this deployer ${o.deployer}`;
  return null;
}

/// What a fresh deploy (no live B in ChainConfig, e.g. after the db:reset of spec §6) does about
/// the Safe factory exchange A already uses. A Safe's address is CREATE2(F, owner), so setting
/// a new F on A changes every owner's Safe address on A and orphans funded Safes. So: no
/// factory on A → deploy one; A's factory is a deployed VerexSafeFactory whose admin is this
/// deployer → keep it (forge's SAFE_FACTORY_ADDR mode), even with --new-factory (Wave 3F: the
/// flag passed out of habit must not orphan Safes that could be kept); anything else → refuse,
/// unless --new-factory, which then deploys a new F in its place.
function chooseFactory(o: { aFactory: Address; hasCode: boolean; admin: Address | null; deployer: Address; newFactory: boolean }): FactoryChoice {
  if (isSameAddress(o.aFactory, zeroAddress)) return { mode: "new" };
  const why = unkeepableFactory(o);
  if (why === null) return { mode: "reuse", F: getAddress(o.aFactory), ...(o.newFactory ? { ignoredNewFactory: true } : {}) };
  if (o.newFactory) return { mode: "new", replaces: getAddress(o.aFactory) };
  return {
    mode: "refuse",
    reason:
      `A.getSafeFactory() is ${o.aFactory}, which ${why}, so it can't be kept. A new F would be set on A and change ` +
      "every owner's Safe address on A (funded Safes are orphaned) — refusing. Pass --new-factory to do that on purpose.",
  };
}

/// The log lines for a fresh deploy's factory choice (main and --dry-run say the same).
function factoryChoiceLines(choice: Exclude<FactoryChoice, { mode: "refuse" }>, dry: boolean): string[] {
  const will = dry ? "would" : "will";
  if (choice.mode === "reuse") {
    const lines = [`A already uses Safe factory F ${choice.F} and the deployer is its admin: ${dry ? "would keep" : "keeping"} it (SAFE_FACTORY_ADDR mode; owners keep their Safe addresses)`];
    if (choice.ignoredNewFactory) lines.push(`--new-factory ignored: A's F is keepable, so it is kept (no Safe address changes)`);
    return lines;
  }
  if (choice.replaces) {
    return [`⚠ --new-factory: A's factory ${choice.replaces} can't be kept; ${dry ? "would deploy" : "deploying"} a new Safe factory F, and A ${will} be re-pointed to it (owners' Safe addresses on A change)`];
  }
  return [`no Safe factory on A: ${dry ? "would deploy" : "deploying"} a new one`];
}

async function readFactoryChoice(ctx: Ctx): Promise<FactoryChoice> {
  const aFactory = await ctx.pc.readContract({ address: ctx.A, abi: CTFExchangeAbi, functionName: "getSafeFactory" });
  let code = false;
  let admin: Address | null = null;
  if (!isSameAddress(aFactory, zeroAddress)) {
    code = await hasCode(ctx, aFactory);
    if (code) {
      try {
        admin = await ctx.pc.readContract({ address: aFactory, abi: VerexSafeFactoryAbi, functionName: "admin" });
      } catch {
        admin = null;
      }
    }
  }
  return chooseFactory({ aFactory, hasCode: code, admin, deployer: ctx.deployer, newFactory: ctx.args.newFactory });
}

/// The exchange B that F's current SafeApprovals approves (its exB()), or null if unreadable.
async function approvedExchangeB(ctx: Ctx, F: Address): Promise<Address | null> {
  try {
    const sa = await ctx.pc.readContract({ address: F, abi: VerexSafeFactoryAbi, functionName: "approvals" });
    return getAddress(await ctx.pc.readContract({ address: sa, abi: SAFE_APPROVALS_ABI, functionName: "exB" }));
  } catch {
    return null;
  }
}

/// --redeploy-b's preconditions (reads only): B and F live, activeExchange legacy, F.admin() is
/// the deployer. Returns the F to keep and the B being replaced.
async function redeployBPreconditions(ctx: Ctx): Promise<{ keepF: Address; oldB: Address }> {
  const cfg = ctx.cfg;
  if (!(await hasCode(ctx, cfg.exchange1271Addr)) || !(await hasCode(ctx, cfg.safeFactoryAddr))) {
    throw new Error("--redeploy-b needs a deployed B and F in ChainConfig; run without it first");
  }
  if (cfg.activeExchange !== "legacy") throw new Error("--redeploy-b is refused while activeExchange is erc1271 — flip back to legacy first");
  const keepF = getAddress(cfg.safeFactoryAddr!);
  const fAdmin = await ctx.pc.readContract({ address: keepF, abi: VerexSafeFactoryAbi, functionName: "admin" });
  if (!isSameAddress(fAdmin, ctx.deployer)) throw new Error(`F.admin() is ${fAdmin}, not the deployer — can't repoint F's approvals`);
  // Checked here, before forge broadcasts: operatorWiring would refuse to re-point A anyway.
  const aFactory = await ctx.pc.readContract({ address: ctx.A, abi: CTFExchangeAbi, functionName: "getSafeFactory" });
  if (!isSameAddress(aFactory, zeroAddress) && !isSameAddress(aFactory, keepF)) {
    throw new Error(`A.getSafeFactory() is ${aFactory}, not ChainConfig's F ${keepF} — refusing --redeploy-b; reconcile A and ChainConfig by hand first`);
  }
  return { keepF, oldB: getAddress(cfg.exchange1271Addr!) };
}

// ── Step 2: B, SafeApprovals, F ─────────────────────────────────────────────

function contractsEnv(ctx: Ctx, keepFactory: Address | null): Record<string, string> {
  const env: Record<string, string> = {
    JUSD_ADDR: ctx.jusd,
    CTF_ADDR: ctx.ctf,
    EXCHANGE_ADDR: ctx.A,
    SAFE_MASTER_COPY: SAFE_L2_130,
    SAFE_FALLBACK_HANDLER: SAFE_FALLBACK_130,
    OPERATOR_ADDR: ctx.operator,
    VEREX_DEPLOYER_KEY: ctx.deployerKey,
  };
  if (keepFactory) env.SAFE_FACTORY_ADDR = keepFactory;
  return env;
}

async function deployContracts(ctx: Ctx, keepFactory: Address | null) {
  step(keepFactory ? `redeploy B (keeping F ${keepFactory})` : "deploy exchange B, SafeApprovals and VerexSafeFactory F");
  const env = contractsEnv(ctx, keepFactory);
  const script = "script/DeploySmartWallets.s.sol";
  const dry = runForge(ctx, { title: "DeploySmartWallets dry run", script, broadcast: false, env });
  const predicted = labelOf(dry, "VerexCTFExchange");
  const out = runForge(ctx, { title: "DeploySmartWallets", script, broadcast: true, env });
  ctx.sent.forge++;
  const B = labelOf(out, "VerexCTFExchange");
  const SA = labelOf(out, "SafeApprovals");
  const F = labelOf(out, "VerexSafeFactory");
  if (!isSameAddress(B, predicted)) log(`  ⚠ B is ${B}, the dry run predicted ${predicted} (the deployer's nonce moved in between)`);
  if (keepFactory && !isSameAddress(F, keepFactory)) throw new Error(`redeploy-B printed F ${F}, expected the kept ${keepFactory}`);
  for (const [n, a] of [["B", B], ["SafeApprovals", SA], ["F", F]] as const) {
    if (!(await hasCode(ctx, a))) throw new Error(`${n} ${a} has no code after the broadcast`);
  }
  // Record at once, so a crash later in this run resumes instead of redeploying.
  await writeConfig(ctx, { exchange1271Addr: B, safeApprovalsAddr: SA, safeFactoryAddr: F });
  return { B, SA, F };
}

// ── Step 3: operator-only transactions by impersonation ─────────────────────

/// Simulates `data` as the operator, then sends it from the operator by impersonation: no
/// signature exists, so nothing is replayable on real Sepolia (§8b item 22). One retry on
/// "nonce too low" with a fresh pending nonce (§8 item 2).
async function sendAsOperator(ctx: Ctx, label: string, to: Address, data: Hex): Promise<Hex> {
  await ctx.pc.call({ account: ctx.operator, to, data });
  for (let attempt = 1; ; attempt++) {
    const nonce = await assertOperatorIdle(ctx);
    let hash: Hex;
    await ctx.test.impersonateAccount({ address: ctx.operator });
    try {
      hash = await ctx.rpcWallet.request({
        method: "eth_sendTransaction",
        params: [{ from: ctx.operator, to, data, nonce: toHex(nonce) }],
      });
    } catch (e) {
      if (attempt === 1 && /nonce too low|nonce.*(already|used)/i.test(errMsg(e))) {
        log(`  ⚠ ${label}: nonce ${nonce} was taken, retrying once with a fresh pending nonce`);
        continue;
      }
      throw e;
    } finally {
      await ctx.test.stopImpersonatingAccount({ address: ctx.operator });
    }
    const rc = await ctx.pc.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`${label} reverted (${hash})`);
    if (!isSameAddress(rc.from, ctx.operator)) throw new Error(`${label}: receipt is from ${rc.from}, not the operator`);
    ctx.sent.operator++;
    log(`  ✓ ${label}  (operator, impersonated, nonce ${nonce}, ${hash})`);
    return hash;
  }
}

type OperatorTx = { label: string; to: Address; data: Hex };

/// The chain state the operator's wiring depends on.
interface WiringState {
  A: Address;
  jusd: Address;
  ctf: Address;
  B: Address;
  F: Address;
  /// A.getSafeFactory() now.
  aFactory: Address;
  /// jUSD.allowance(operator, B) and CTF.isApprovedForAll(operator, B) now.
  allowance: bigint;
  approved: boolean;
  newFactory: boolean;
}

/// The operator-only transactions a run would really send for this state (only the missing
/// ones), and the notes it prints. Throws — the run's refusal — when A names another non-zero
/// factory and --new-factory is absent. Pure, so --dry-run lists exactly what a real run sends.
function planOperatorWiring(s: WiringState): { todo: OperatorTx[]; notes: string[] } {
  const todo: OperatorTx[] = [];
  const notes: string[] = [];
  if (!isSameAddress(s.aFactory, s.F)) {
    if (!isSameAddress(s.aFactory, zeroAddress)) {
      if (!s.newFactory) {
        throw new Error(
          `A.getSafeFactory() is ${s.aFactory}, not F ${s.F}: re-pointing A would change every owner's Safe address on A ` +
            "(funded Safes are orphaned) — refusing. Pass --new-factory to re-point it on purpose.",
        );
      }
      notes.push(`⚠ --new-factory: A.getSafeFactory() is ${s.aFactory}; it is re-pointed to F ${s.F} (owners' Safe addresses on A change)`);
    }
    todo.push({ label: `A.setSafeFactory(${s.F})`, to: s.A, data: encodeFunctionData({ abi: CTFExchangeAbi, functionName: "setSafeFactory", args: [s.F] }) });
  } else notes.push("· A.getSafeFactory() is already F");
  if (s.allowance < OPERATOR_JUSD_APPROVAL) {
    todo.push({
      label: `jUSD.approve(B, ${formatUnits(OPERATOR_JUSD_APPROVAL, 6)} jUSD)`,
      to: s.jusd,
      data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [s.B, OPERATOR_JUSD_APPROVAL] }),
    });
  } else notes.push(`· operator's jUSD allowance to B is already ${formatUnits(s.allowance, 6)} jUSD`);
  if (!s.approved) {
    todo.push({ label: "CTF.setApprovalForAll(B, true)", to: s.ctf, data: encodeFunctionData({ abi: ERC1155_ABI, functionName: "setApprovalForAll", args: [s.B, true] }) });
  } else notes.push("· operator's CTF approval for B is already set");
  return { todo, notes };
}

async function readWiringState(ctx: Ctx, B: Address, F: Address): Promise<WiringState> {
  const [aFactory, allowance, approved] = await Promise.all([
    ctx.pc.readContract({ address: ctx.A, abi: CTFExchangeAbi, functionName: "getSafeFactory" }),
    ctx.pc.readContract({ address: ctx.jusd, abi: ERC20_ABI, functionName: "allowance", args: [ctx.operator, B] }),
    ctx.pc.readContract({ address: ctx.ctf, abi: ERC1155_ABI, functionName: "isApprovedForAll", args: [ctx.operator, B] }),
  ]);
  return { A: ctx.A, jusd: ctx.jusd, ctf: ctx.ctf, B, F, aFactory, allowance, approved, newFactory: ctx.args.newFactory };
}

async function operatorWiring(ctx: Ctx, B: Address, F: Address) {
  step("operator-only transactions (anvil_impersonateAccount, no signature)");
  const { todo, notes } = planOperatorWiring(await readWiringState(ctx, B, F));
  for (const n of notes) log(`  ${n}`);
  if (todo.length === 0) return;
  await preflight(ctx, DEPLOYER_MIN);
  for (const t of todo) await sendAsOperator(ctx, t.label, t.to, t.data);
}

/// The resume branch's own refusal (main): a live B with F or SafeApprovals missing in
/// ChainConfig or without code. Returns the B and F a resume wires.
async function resumeTargets(ctx: Ctx): Promise<{ B: Address; F: Address }> {
  const cfg = ctx.cfg;
  const fLive = await hasCode(ctx, cfg.safeFactoryAddr);
  const saLive = await hasCode(ctx, cfg.safeApprovalsAddr);
  if (!fLive || !saLive) {
    throw new Error("ChainConfig is half-written: exchange1271Addr has code but safeFactoryAddr/safeApprovalsAddr is missing or has no code — fix the row by hand");
  }
  return { B: getAddress(cfg.exchange1271Addr!), F: getAddress(cfg.safeFactoryAddr!) };
}

// ── Step 4: paymaster ───────────────────────────────────────────────────────

async function ensurePaymaster(ctx: Ctx) {
  step("VerexPaymaster P (EntryPoint v0.7, 10 ETH deposit)");
  const recorded = ctx.cfg.paymasterAddr;
  if (recorded && (await hasCode(ctx, recorded))) {
    const P = getAddress(recorded);
    const signer = await ctx.pc.readContract({ address: P, abi: PAYMASTER_ABI, functionName: "verifyingSigner" });
    if (!isSameAddress(signer, ctx.paymasterSigner)) {
      throw new Error(`recorded paymaster ${P} has verifyingSigner ${signer}, but VEREX_PAYMASTER_SIGNER_KEY is ${ctx.paymasterSigner} — fix by hand`);
    }
    log(`  · already deployed: ${P}`);
    return P;
  }
  if (recorded) log(`  ⚠ ChainConfig.paymasterAddr ${recorded} has no code — deploying a new one`);
  if (!existsSync(resolve(CONTRACTS_DIR, "lib-aa/account-abstraction")) || !existsSync(resolve(CONTRACTS_DIR, "lib-aa/oz-v5"))) {
    throw new Error("packages/contracts/lib-aa is missing — run scripts/aa-libs.sh first (it is gitignored)");
  }
  await preflight(ctx, DEPLOYER_MIN_WITH_PAYMASTER);
  const env = { PAYMASTER_SIGNER_ADDR: ctx.paymasterSigner, VEREX_DEPLOYER_KEY: ctx.deployerKey };
  const script = "script-aa/DeployPaymaster.s.sol";
  runForge(ctx, { title: "DeployPaymaster dry run", script, profile: "aa", broadcast: false, env });
  const out = runForge(ctx, { title: "DeployPaymaster", script, profile: "aa", broadcast: true, env });
  ctx.sent.forge++;
  const P = labelOf(out, "VerexPaymaster");
  if (!(await hasCode(ctx, P))) throw new Error(`paymaster ${P} has no code after the broadcast`);
  await writeConfig(ctx, { paymasterAddr: P });
  return P;
}

// ── Step 5: registerToken on B ──────────────────────────────────────────────

async function registerMarkets(ctx: Ctx, B: Address) {
  step("registerToken on B for every Market row (deployer = B's admin)");
  const markets = await ctx.prisma.market.findMany({
    select: { slug: true, yesTokenId: true, noTokenId: true, conditionId: true },
    orderBy: { createdAt: "asc" },
  });
  let already = 0;
  const todo: typeof markets = [];
  for (const m of markets) {
    const [complement, cid] = await ctx.pc.readContract({ address: B, abi: CTFExchangeAbi, functionName: "registry", args: [BigInt(m.yesTokenId)] });
    if (complement === 0n) {
      todo.push(m);
      continue;
    }
    if (complement !== BigInt(m.noTokenId) || cid.toLowerCase() !== m.conditionId.toLowerCase()) {
      throw new Error(`${m.slug}: B has its YES token registered as (${complement}, ${cid}), not (${m.noTokenId}, ${m.conditionId})`);
    }
    already++;
  }
  log(`  · ${markets.length} Market rows: ${already} already registered on B, ${todo.length} to register`);
  if (todo.length === 0) return;
  await preflight(ctx, DEPLOYER_MIN);
  for (const m of todo) {
    try {
      const hash = await exchangeSdk.registerToken(ctx.pc, ctx.deployerWallet, B, BigInt(m.yesTokenId), BigInt(m.noTokenId), m.conditionId as Hex);
      ctx.sent.register++;
      log(`  ✓ registerToken ${m.slug}  (${hash})`);
    } catch (e) {
      if (revertName(e) === "AlreadyRegistered") {
        log(`  · ${m.slug}: AlreadyRegistered (ignored)`);
        continue;
      }
      throw e;
    }
  }
}

// ── --redeploy-b: Safes that still approve only the old B ───────────────────

async function reportSafesToReapprove(ctx: Ctx, F: Address, newB: Address, oldB: Address | null) {
  step("existing Safes that must approve the new B (owner-signed MultiSend SafeTx)");
  // Only the fork's own blocks can hold F's events. anvil_nodeInfo also carries the fork URL
  // (with its API key): read forkBlockNumber only, never print the object.
  const info = (await forkRpc(ctx.rpcUrl, "anvil_nodeInfo")) as { forkConfig?: { forkBlockNumber?: number } } | null;
  const fromBlock = BigInt(info?.forkConfig?.forkBlockNumber ?? 0) + 1n;
  const logs = await ctx.pc.getLogs({ address: F, event: PROXY_CREATION, fromBlock, toBlock: "latest" });
  let pending = 0;
  for (const l of logs) {
    const safe = getAddress(l.args.proxy!);
    const owner = getAddress(l.args.owner!);
    const [allowance, approved] = await Promise.all([
      ctx.pc.readContract({ address: ctx.jusd, abi: ERC20_ABI, functionName: "allowance", args: [safe, newB] }),
      ctx.pc.readContract({ address: ctx.ctf, abi: ERC1155_ABI, functionName: "isApprovedForAll", args: [safe, newB] }),
    ]);
    if (allowance > 0n && approved) continue;
    pending++;
    const nonce = await ctx.pc.readContract({ address: safe, abi: SafeAbi, functionName: "nonce" });
    const tx = buildSafeTx({
      to: MULTISEND_CALL_ONLY_130,
      operation: 1,
      nonce,
      data: encodeMultiSend([
        { to: ctx.jusd, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [newB, maxUint256] }) },
        { to: ctx.ctf, data: encodeFunctionData({ abi: ERC1155_ABI, functionName: "setApprovalForAll", args: [newB, true] }) },
      ]),
    });
    const digest = hashTypedData(safeTxTypedData({ safe, chainId: FORK_CHAIN_ID, tx }));
    log(`  • Safe ${safe} (owner ${owner}), Safe nonce ${nonce}`);
    log(`    SafeTx to=${tx.to} operation=1 data=${tx.data}`);
    log(`    EIP-712 digest for the owner: ${digest}`);
  }
  log(`  · ${logs.length} Safe(s) created by F; ${pending} still need the owner's approval SafeTx (POST /relayer/safe/exec {purpose:"approve"})`);
  if (!oldB) return;
  const rows = await ctx.prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM "Order"
    WHERE status IN ('OPEN', 'PARTIALLY_FILLED') AND lower("exchange") = lower(${oldB})`;
  const n = rows[0]?.n ?? 0;
  if (n > 0) log(`  ⚠ ${n} OPEN/PARTIALLY_FILLED order(s) were signed for the old B ${oldB}; they stay parked (never cancelled)`);
}

// ── --dry-run: forge simulations and the plan, nothing sent ─────────────────

async function dryRunPlan(ctx: Ctx) {
  step("--dry-run: forge simulations only; nothing is sent and ChainConfig is not written");
  const cfg = ctx.cfg;
  const bLive = await hasCode(ctx, cfg.exchange1271Addr);
  // The same decisions (and refusals) as a real run, then forge's simulation.
  let deploy = false;
  let keepF: Address | null = null;
  if (ctx.args.redeployB) {
    keepF = (await redeployBPreconditions(ctx)).keepF;
    log(`  · --redeploy-b: would keep F ${keepF} and deploy a new B and SafeApprovals`);
    deploy = true;
  } else if (!bLive) {
    const choice = await readFactoryChoice(ctx);
    if (choice.mode === "refuse") throw new Error(choice.reason);
    keepF = choice.mode === "reuse" ? choice.F : null;
    for (const l of factoryChoiceLines(choice, true)) log(`  ${l.startsWith("⚠") ? l : `· ${l}`}`);
    deploy = true;
  }
  /// The operator txs a real run would send for (B, F), with the same reads and refusal.
  const listOperatorTxs = async (B: Address, F: Address) => {
    const { todo, notes } = planOperatorWiring(await readWiringState(ctx, B, F));
    for (const n of notes) log(`  ${n}`);
    log(
      todo.length === 0
        ? "  would send no operator transaction (all three are already in place)"
        : `  would send as the operator (impersonated, one at a time): ${todo.map((t) => t.label).join(", ")}`,
    );
  };
  if (deploy) {
    const out = runForge(ctx, { title: "DeploySmartWallets dry run", script: "script/DeploySmartWallets.s.sol", broadcast: false, env: contractsEnv(ctx, keepF) });
    const B = labelOf(out, "VerexCTFExchange");
    const F = labelOf(out, "VerexSafeFactory");
    if (keepF && !isSameAddress(F, keepF)) throw new Error(`the dry run printed F ${F}, expected the kept ${keepF}`);
    log(`  would deploy B ${B} and SafeApprovals ${labelOf(out, "SafeApprovals")}; F ${F} (${keepF ? "kept" : "new"})`);
    await listOperatorTxs(B, F);
  } else {
    // The real resume branch: its half-written-row refusal, then operatorWiring's reads and refusal.
    const { B, F } = await resumeTargets(ctx);
    log(`  · B already deployed: ${B} (F ${F}) — a real run resumes: wiring, paymaster, registration`);
    await listOperatorTxs(B, F);
  }
  if (!(await hasCode(ctx, cfg.paymasterAddr))) {
    const out = runForge(ctx, {
      title: "DeployPaymaster dry run",
      script: "script-aa/DeployPaymaster.s.sol",
      profile: "aa",
      broadcast: false,
      env: { PAYMASTER_SIGNER_ADDR: ctx.paymasterSigner, VEREX_DEPLOYER_KEY: ctx.deployerKey },
    });
    log(`  would deploy P ${labelOf(out, "VerexPaymaster")} with a 10 ETH deposit`);
  } else log(`  · P already deployed: ${cfg.paymasterAddr}`);
  const n = await ctx.prisma.market.count();
  log(`  would register up to ${n} Market rows on B (skipping any already registered)`);
}

// ── Step 6: verification ────────────────────────────────────────────────────

type CheckState = "ok" | "fail" | "pending";

/// WP8's /config checks (spec §8 item 7 moved the exchanges/safeFactory checks from WP9b's test
/// to WP8's). A field the API does not send at all is PENDING, never a pass (Wave 2F): the run
/// exits 3 until WP9b's wiring is live. A field sent as null or a wrong value fails.
function apiConfigChecks(conf: unknown, w: { A: Address; B: Address; F: Address; active: "legacy" | "erc1271" }): { state: CheckState; label: string }[] {
  const out: { state: CheckState; label: string }[] = [];
  const add = (cond: boolean, label: string) => out.push({ state: cond ? "ok" : "fail", label });
  const pend = (label: string) => out.push({ state: "pending", label: `${label} — /config doesn't send it yet (WP9b wiring not live); re-run --verify-only once it is` });
  const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object";
  const c: Record<string, any> = isObj(conf) ? conf : {};

  const fork = apiForkProblem(conf);
  add(fork === null, fork ?? "/config: the API runs on the loopback Sepolia fork (chainId 11155111)");
  const activeAddr = w.active === "erc1271" ? w.B : w.A;
  add(isSameAddress(c.exchange, activeAddr), `/config.exchange == ${w.active === "erc1271" ? "B" : "A"} ${activeAddr}`);
  if (!("exchanges" in c)) {
    pend("/config.exchanges.legacy == A");
    pend("/config.exchanges.erc1271 == B");
  } else {
    add(isSameAddress(c.exchanges?.legacy, w.A), "/config.exchanges.legacy == A");
    if (isObj(c.exchanges) && !("erc1271" in c.exchanges)) pend("/config.exchanges.erc1271 == B");
    else add(isSameAddress(c.exchanges?.erc1271, w.B), "/config.exchanges.erc1271 == B");
  }
  if (!("safeFactory" in c)) pend("/config.safeFactory == F");
  else add(isSameAddress(c.safeFactory, w.F), "/config.safeFactory == F");
  if (!("activeExchange" in c)) pend(`/config.activeExchange == ${w.active}`);
  else add(c.activeExchange === w.active, `/config.activeExchange == ${w.active}`);
  return out;
}

/// 1 when any check failed, else 3 when any is pending (not passed), else 0.
function exitCodeFor(failures: number, pending: number): 0 | 1 | 3 {
  return failures > 0 ? 1 : pending > 0 ? 3 : 0;
}

async function verify(ctx: Ctx): Promise<{ failures: number; pending: number }> {
  step("verify (eth_call, ChainConfig, /config, /markets)");
  let failures = 0;
  let pending = 0;
  const ok = (cond: boolean, label: string) => {
    if (!cond) failures++;
    log(`  ${cond ? "✓" : "✗"} ${label}`);
  };
  const warn = (label: string) => log(`  ⚠ ${label}`);
  const cfg = ctx.cfg;
  if (!cfg.exchange1271Addr || !cfg.safeFactoryAddr || !cfg.safeApprovalsAddr || !cfg.paymasterAddr) {
    ok(false, "ChainConfig has exchange1271Addr, safeFactoryAddr, safeApprovalsAddr and paymasterAddr");
    return { failures, pending };
  }
  const B = getAddress(cfg.exchange1271Addr);
  const F = getAddress(cfg.safeFactoryAddr);
  const SA = getAddress(cfg.safeApprovalsAddr);
  const P = getAddress(cfg.paymasterAddr);
  const rc = <T>(address: Address, abi: any, functionName: string, args: unknown[] = []) =>
    ctx.pc.readContract({ address, abi, functionName, args } as any) as Promise<T>;

  // Exchange B
  ok(await hasCode(ctx, B), `B ${B} has code`);
  ok(isSameAddress(await rc<Address>(B, CTFExchangeAbi, "getCollateral"), ctx.jusd), "B.getCollateral() == jUSD");
  ok(isSameAddress(await rc<Address>(B, CTFExchangeAbi, "getCtf"), ctx.ctf), "B.getCtf() == CTF");
  ok(isSameAddress(await rc<Address>(ctx.A, CTFExchangeAbi, "getSafeFactory"), F), "A.getSafeFactory() == F");
  ok(isSameAddress(await rc<Address>(B, CTFExchangeAbi, "getSafeFactory"), F), "B.getSafeFactory() == F");
  ok(await rc<boolean>(B, CTFExchangeAbi, "isOperator", [ctx.operator]), "B.isOperator(operator)");
  ok(await rc<boolean>(B, CTFExchangeAbi, "isAdmin", [ctx.operator]), "B.isAdmin(operator)");
  ok(await rc<boolean>(B, CTFExchangeAbi, "isAdmin", [ctx.deployer]), "B.isAdmin(deployer) (registers markets on B)");
  const allowance = await rc<bigint>(ctx.jusd, ERC20_ABI, "allowance", [ctx.operator, B]);
  ok(allowance >= OPERATOR_JUSD_APPROVAL, `operator's jUSD allowance to B = ${formatUnits(allowance, 6)} jUSD (≥ ${formatUnits(OPERATOR_JUSD_APPROVAL, 6)})`);
  ok(await rc<boolean>(ctx.ctf, ERC1155_ABI, "isApprovedForAll", [ctx.operator, B]), "CTF.isApprovedForAll(operator, B)");

  // Registry on B for every Market row (both directions).
  const markets = await ctx.prisma.market.findMany({ select: { slug: true, yesTokenId: true, noTokenId: true, conditionId: true, groupId: true } });
  let registered = 0;
  const missing: string[] = [];
  for (const m of markets) {
    const yes = BigInt(m.yesTokenId);
    const no = BigInt(m.noTokenId);
    const [c1, cid1] = await rc<readonly [bigint, Hex]>(B, CTFExchangeAbi, "registry", [yes]);
    const [c2, cid2] = await rc<readonly [bigint, Hex]>(B, CTFExchangeAbi, "registry", [no]);
    const good = c1 === no && c2 === yes && cid1.toLowerCase() === m.conditionId.toLowerCase() && cid2.toLowerCase() === m.conditionId.toLowerCase();
    if (good) registered++;
    else missing.push(m.slug);
  }
  ok(missing.length === 0, `B.registry(yes) and registry(no) set for ${registered}/${markets.length} Market rows${missing.length ? ` — missing: ${missing.join(", ")}` : ""}`);

  // F and SafeApprovals
  ok(isSameAddress(await rc<Address>(F, VerexSafeFactoryAbi, "masterCopy"), SAFE_L2_130), "F.masterCopy() == GnosisSafeL2 1.3.0");
  ok(isSameAddress(await rc<Address>(F, VerexSafeFactoryAbi, "fallbackHandler"), SAFE_FALLBACK_130), "F.fallbackHandler() == CompatibilityFallbackHandler 1.3.0");
  ok(isSameAddress(await rc<Address>(F, VerexSafeFactoryAbi, "approvals"), SA), "F.approvals() == SafeApprovals");
  ok(isSameAddress(await rc<Address>(F, VerexSafeFactoryAbi, "admin"), ctx.deployer), "F.admin() == deployer");
  const [saJusd, saCtf, saA, saB] = await Promise.all(
    (["jusd", "ctf", "exA", "exB"] as const).map((fn) => rc<Address>(SA, SAFE_APPROVALS_ABI, fn)),
  );
  ok(isSameAddress(saJusd, ctx.jusd) && isSameAddress(saCtf, ctx.ctf) && isSameAddress(saA, ctx.A) && isSameAddress(saB, B), "SafeApprovals = (jUSD, CTF, A, B)");
  const probe = getAddress("0x000000000000000000000000000000000000dEaD");
  const [viaF, viaA, viaB] = await Promise.all([
    rc<Address>(F, VerexSafeFactoryAbi, "computeProxyAddress", [probe]),
    rc<Address>(ctx.A, CTFExchangeAbi, "getSafeAddress", [probe]),
    rc<Address>(B, CTFExchangeAbi, "getSafeAddress", [probe]),
  ]);
  ok(isSameAddress(viaF, viaA) && isSameAddress(viaA, viaB), `Safe address of a probe owner: F == A == B (${viaF})`);

  // Paymaster
  const deposit = await rc<bigint>(ENTRY_POINT_07, ENTRY_POINT_ABI, "balanceOf", [P]);
  if (deposit === PAYMASTER_DEPOSIT) ok(true, `EntryPoint.balanceOf(P) == 10 ETH`);
  else if (deposit > 0n) warn(`EntryPoint.balanceOf(P) = ${formatEther(deposit)} ETH (not 10: sponsorship has spent some; not topped up)`);
  else ok(false, "EntryPoint.balanceOf(P) is 0");
  ok(isSameAddress(await rc<Address>(P, PAYMASTER_ABI, "verifyingSigner"), ctx.paymasterSigner), `P.verifyingSigner() == ${ctx.paymasterSigner} (VEREX_PAYMASTER_SIGNER_KEY)`);
  ok(isSameAddress(await rc<Address>(P, PAYMASTER_ABI, "entryPoint"), ENTRY_POINT_07), "P.entryPoint() == EntryPoint v0.7");
  ok(isSameAddress(await rc<Address>(P, PAYMASTER_ABI, "owner"), ctx.deployer), "P.owner() == deployer");

  // ChainConfig
  ok(isSameAddress(cfg.exchangeAddr, ctx.A), `ChainConfig.exchangeAddr is still A ${ctx.A}`);
  ok(cfg.activeExchange === "legacy" || cfg.activeExchange === "erc1271", `ChainConfig.activeExchange = ${cfg.activeExchange} (this script never changes it)`);

  // The live API (spec §8 item 7: WP8's test checks /config.exchanges and safeFactory).
  try {
    const conf: unknown = await (await fetch(`${ctx.args.api}/config`, { signal: AbortSignal.timeout(5_000) })).json();
    const active = cfg.activeExchange === "erc1271" ? "erc1271" : "legacy";
    for (const c of apiConfigChecks(conf, { A: ctx.A, B, F, active })) {
      if (c.state === "pending") {
        pending++;
        log(`  … PENDING ${c.label}`);
      } else ok(c.state === "ok", c.label);
    }
  } catch (e) {
    ok(false, `/config answered (${errMsg(e)})`);
  }
  try {
    const res = (await (await fetch(`${ctx.args.api}/markets`, { signal: AbortSignal.timeout(10_000) })).json()) as {
      markets: { slug: string; status: string; yesTokenId: string; conditionId: string }[];
    };
    const jays = res.markets.filter((m) => !m.slug.startsWith("e2e-sw-"));
    // /markets leaves out the members of a group, so count the same rows in the database.
    const expected = markets.filter((m) => m.groupId === null && !m.slug.startsWith("e2e-sw-")).length;
    ok(jays.length === expected, `/markets lists ${jays.length} non-e2e markets (the database has ${expected})`);
    if (existsSync(SNAPSHOT_PATH)) {
      const snap = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as { slug: string; status: string; yesTokenId: string; conditionId: string }[];
      const same = snap.filter((s) => {
        const m = res.markets.find((x) => x.slug === s.slug);
        return m && m.status === s.status && m.yesTokenId === s.yesTokenId && m.conditionId === s.conditionId;
      });
      ok(same.length === snap.length, `WP0 snapshot: ${same.length}/${snap.length} markets unchanged (slug, status, YES token, condition)`);
    }
  } catch (e) {
    ok(false, `/markets answered (${errMsg(e)})`);
  }
  return { failures, pending };
}

// ── main ────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = readEnv(["VEREX_RPC_URL", "VEREX_CHAIN_ID", "VEREX_DEPLOYER_KEY", "VEREX_PAYMASTER_SIGNER_KEY", "DATABASE_URL"] as const);
  const rpcUrl = env.VEREX_RPC_URL ?? DEFAULT_FORK_RPC;

  step("fork guard (T16)");
  const fork = await assertLocalFork(rpcUrl);
  log(`  ✓ ${fork.rpcUrl} is ${fork.clientVersion}, chain ${fork.chainIdHex}`);
  if (env.VEREX_CHAIN_ID && Number(env.VEREX_CHAIN_ID) !== FORK_CHAIN_ID) {
    throw new Error(`VEREX_CHAIN_ID is ${env.VEREX_CHAIN_ID}, expected ${FORK_CHAIN_ID}`);
  }
  if (!isPrivateKeyHex(env.VEREX_DEPLOYER_KEY)) throw new Error("VEREX_DEPLOYER_KEY is missing or not 0x + 64 hex (repo-root .env; see scripts/README.md)");
  if (!isPrivateKeyHex(env.VEREX_PAYMASTER_SIGNER_KEY)) throw new Error("VEREX_PAYMASTER_SIGNER_KEY is missing or not 0x + 64 hex");
  const deployerKey = env.VEREX_DEPLOYER_KEY;
  SECRETS.push(deployerKey, env.VEREX_PAYMASTER_SIGNER_KEY);
  const deployer = privateKeyToAccount(deployerKey).address;
  const paymasterSigner = privateKeyToAccount(env.VEREX_PAYMASTER_SIGNER_KEY).address;

  const prisma = new PrismaClient(env.DATABASE_URL ? { datasourceUrl: env.DATABASE_URL } : undefined);
  try {
    const cfg = await prisma.chainConfig.findUnique({ where: { id: 1 } });
    if (!cfg) throw new Error("no ChainConfig row 1 — seed the database first");
    if (cfg.chainId !== FORK_CHAIN_ID) throw new Error(`ChainConfig.chainId is ${cfg.chainId}, expected ${FORK_CHAIN_ID}`);
    const ctx: Ctx = {
      ...makeClients(rpcUrl, deployerKey),
      args,
      rpcUrl,
      prisma,
      cfg,
      A: getAddress(cfg.exchangeAddr),
      jusd: getAddress(cfg.jusdAddr),
      ctf: getAddress(cfg.ctfAddr),
      operator: getAddress(cfg.operator),
      deployer,
      paymasterSigner,
      deployerKey,
      secrets: SECRETS,
      sent: { forge: 0, operator: 0, register: 0, configWrites: 0 },
      preflightDone: false,
    };
    if (isSameAddress(deployer, ctx.operator)) throw new Error("VEREX_DEPLOYER_KEY is the operator's key — it must be a fresh key");
    if (isSameAddress(paymasterSigner, ctx.operator)) throw new Error("VEREX_PAYMASTER_SIGNER_KEY is the operator's key — it must be a fresh key");
    log(`  exchange A ${ctx.A} · jUSD ${ctx.jusd} · CTF ${ctx.ctf}`);
    log(`  operator ${ctx.operator} · deployer ${deployer} · paymaster signer ${paymasterSigner}`);
    log(`  ChainConfig: B ${cfg.exchange1271Addr ?? "—"} · F ${cfg.safeFactoryAddr ?? "—"} · SafeApprovals ${cfg.safeApprovalsAddr ?? "—"} · P ${cfg.paymasterAddr ?? "—"} · active ${cfg.activeExchange}`);

    if (args.dryRun) {
      await dryRunPlan(ctx);
      log("\n✓ dry run done — nothing was sent");
      return;
    }

    if (!args.verifyOnly) {
      // ── B, SafeApprovals, F
      const bLive = await hasCode(ctx, cfg.exchange1271Addr);
      if (bLive && !args.redeployB) {
        const { B, F } = await resumeTargets(ctx);
        step(`exchange B already deployed: ${B} (F ${F}) — going straight to wiring and registration`);
        await operatorWiring(ctx, B, F);
        await ensurePaymaster(ctx);
        await registerMarkets(ctx, B);
      } else if (args.redeployB) {
        const { keepF, oldB } = await redeployBPreconditions(ctx);
        await preflight(ctx, DEPLOYER_MIN);
        const { B, F } = await deployContracts(ctx, keepF);
        log(`  · old B ${oldB} stays deployed; ChainConfig now points at the new B`);
        await operatorWiring(ctx, B, F);
        await ensurePaymaster(ctx);
        await registerMarkets(ctx, B);
        await reportSafesToReapprove(ctx, F, B, oldB);
      } else {
        if (cfg.exchange1271Addr) log(`\n  ⚠ ChainConfig.exchange1271Addr ${cfg.exchange1271Addr} has no code — deploying a new B`);
        // Wave 2F: keep A's Safe factory when we can, so no owner's Safe address moves.
        const choice = await readFactoryChoice(ctx);
        if (choice.mode === "refuse") throw new Error(choice.reason);
        const keepF = choice.mode === "reuse" ? choice.F : null;
        // The B that A's factory approves today, read before forge repoints F at a new SafeApprovals.
        const oldB = keepF ? await approvedExchangeB(ctx, keepF) : null;
        log("");
        for (const l of factoryChoiceLines(choice, false)) log(`  ${l.startsWith("⚠") ? l : `· ${l}`}`);
        await preflight(ctx, (await hasCode(ctx, cfg.paymasterAddr)) ? DEPLOYER_MIN : DEPLOYER_MIN_WITH_PAYMASTER);
        const { B, F } = await deployContracts(ctx, keepF);
        await operatorWiring(ctx, B, F);
        await ensurePaymaster(ctx);
        await registerMarkets(ctx, B);
        // Safes F created before approve only the old B; their owners must approve the new one.
        if (keepF) await reportSafesToReapprove(ctx, F, B, oldB);
      }
    }

    await refreshConfig(ctx);
    const { failures, pending } = await verify(ctx);

    step("summary");
    const c = ctx.cfg;
    log(`  exchange B (VerexCTFExchange)   ${c.exchange1271Addr ?? "—"}`);
    log(`  SafeApprovals                   ${c.safeApprovalsAddr ?? "—"}`);
    log(`  VerexSafeFactory F              ${c.safeFactoryAddr ?? "—"}`);
    log(`  VerexPaymaster P                ${c.paymasterAddr ?? "—"}`);
    log(`  activeExchange                  ${c.activeExchange} (unchanged; flip with set-active-exchange.ts)`);
    const s = ctx.sent;
    const total = s.forge + s.operator + s.register;
    if (args.verifyOnly) log("  --verify-only: nothing was sent");
    else if (total === 0 && s.configWrites === 0) log("  already deployed — nothing was sent and ChainConfig was not changed");
    else log(`  sent this run: ${s.forge} forge broadcast(s), ${s.operator} operator tx(s) by impersonation, ${s.register} registerToken tx(s); ${s.configWrites} ChainConfig write(s)`);
    process.exitCode = exitCodeFor(failures, pending);
    if (failures > 0) console.error(`\n✗ ${failures} check(s) failed${pending > 0 ? `, ${pending} pending` : ""}`);
    else if (pending > 0) {
      console.error(`\n… ${pending} check(s) PENDING — not passed (exit 3). WP8's /config checks (spec §8 item 7) wait for WP9b's wiring on :4000; re-run --verify-only then.`);
    } else log("\n✓ all checks passed");
  } finally {
    await prisma.$disconnect();
  }
}

// ── Self-test (offline: pure decisions only, no chain, DB or API) ───────────

function selfTest(): number {
  let passed = 0;
  let failed = 0;
  const check = (cond: boolean, label: string) => {
    if (cond) passed++;
    else failed++;
    console.log(`${cond ? "ok  " : "FAIL"}  ${label}`);
  };
  const throws = (fn: () => unknown, re: RegExp) => {
    try {
      fn();
      return false;
    } catch (e) {
      return re.test((e as Error).message);
    }
  };

  // Fresh deploy: which Safe factory (Wave 2F).
  const deployer = getAddress("0xcca619C1a00cC373FB66bAbE3EE74B01450fB6B0");
  const F = getAddress("0xDeED1eee6f80176aBF5d9f2Ba95c613891Fe7877");
  const other = getAddress("0x000000000000000000000000000000000000bEEF");
  const base: Parameters<typeof chooseFactory>[0] = { aFactory: F, hasCode: true, admin: deployer, deployer, newFactory: false };
  const mode = (o: Partial<typeof base>) => chooseFactory({ ...base, ...o });
  check(mode({ aFactory: zeroAddress }).mode === "new", "factory: none on A → deploy a new F");
  check(mode({ aFactory: zeroAddress, newFactory: true }).mode === "new", "factory: none on A with --new-factory → new F");
  const reuse = mode({ aFactory: F.toLowerCase() as Address, admin: deployer.toLowerCase() as Address });
  check(reuse.mode === "reuse" && reuse.F === F, "factory: A's F with code and admin == deployer (any case) → keep it, checksummed");
  const notAdmin = mode({ admin: other });
  check(notAdmin.mode === "refuse" && /admin 0x0+bEEF, not this deployer/.test(notAdmin.reason) && /--new-factory/.test(notAdmin.reason), "factory: admin is someone else → refuse, naming --new-factory");
  const notF = mode({ admin: null });
  check(notF.mode === "refuse" && /not a VerexSafeFactory/.test(notF.reason), "factory: admin() fails → refuse");
  const noCode = mode({ hasCode: false, admin: null });
  check(noCode.mode === "refuse" && /has no code/.test(noCode.reason), "factory: no code at A's factory → refuse");
  const replaced = mode({ admin: other, newFactory: true });
  check(replaced.mode === "new" && replaced.replaces === F, "factory: not keepable (another admin) + --new-factory → new F, replacing A's");
  check(mode({ hasCode: false, admin: null, newFactory: true }).mode === "new", "factory: not keepable (no code) + --new-factory → new F");
  check(mode({ admin: null, newFactory: true }).mode === "new", "factory: not keepable (not a VerexSafeFactory) + --new-factory → new F");
  const keptAnyway = mode({ newFactory: true });
  check(keptAnyway.mode === "reuse" && keptAnyway.F === F && keptAnyway.ignoredNewFactory === true, "factory: keepable + --new-factory → still kept (Wave 3F), flag reported as ignored");
  check(mode({}).mode === "reuse" && !(mode({}) as { ignoredNewFactory?: boolean }).ignoredNewFactory, "factory: keepable without the flag → kept, nothing ignored");
  const noneNew = mode({ aFactory: zeroAddress });
  check(noneNew.mode === "new" && noneNew.replaces === undefined, "factory: none on A → new F that replaces nothing");
  check(factoryChoiceLines(keptAnyway as Exclude<FactoryChoice, { mode: "refuse" }>, true).some((l) => /--new-factory ignored/.test(l)), "factory lines: the ignored flag is said out loud");
  check(factoryChoiceLines(replaced as Exclude<FactoryChoice, { mode: "refuse" }>, false).some((l) => /re-pointed.*Safe addresses on A change/.test(l)), "factory lines: a replaced F warns that Safe addresses change");

  // Operator wiring (main and --dry-run share it): only the missing txs, and the same refusal.
  const Ax = getAddress("0x5CDb61BbEB1251637811776Dc336df5ae6893cE6");
  const Bx = getAddress("0xADdFC5A8e081398bC233f26A6616fa98B21F3F38");
  const jusdX = getAddress("0x9aAE000000000000000000000000000000000001");
  const ctfX = getAddress("0x00000000000000000000000000000000000C7F00");
  const ws: WiringState = { A: Ax, jusd: jusdX, ctf: ctfX, B: Bx, F, aFactory: F, allowance: parseUnits("100000", 6), approved: true, newFactory: false };
  const labels = (o: Partial<WiringState>) => planOperatorWiring({ ...ws, ...o }).todo.map((t) => t.label.split("(")[0]).join(",");
  check(labels({}) === "", "wiring: everything in place → no operator tx");
  check(labels({ aFactory: zeroAddress, allowance: 0n, approved: false }) === "A.setSafeFactory,jUSD.approve,CTF.setApprovalForAll", "wiring: fresh → all three, in order");
  check(labels({ allowance: parseUnits("99999", 6) }) === "jUSD.approve", "wiring: allowance below 100,000 jUSD → only the approve");
  check(labels({ approved: false }) === "CTF.setApprovalForAll", "wiring: CTF not approved → only setApprovalForAll");
  check(throws(() => planOperatorWiring({ ...ws, aFactory: other }), /not F .*refusing\. Pass --new-factory/), "wiring: A names another factory, no flag → the resume branch's refusal");
  const rp = planOperatorWiring({ ...ws, aFactory: other, newFactory: true });
  check(rp.todo.map((t) => t.label).join() === `A.setSafeFactory(${F})` && rp.notes.some((n) => /re-pointed/.test(n)), "wiring: another factory + --new-factory → re-point A, with the warning");
  const setF = planOperatorWiring({ ...ws, aFactory: zeroAddress }).todo[0]!;
  check(setF.to === Ax && setF.data.startsWith(encodeFunctionData({ abi: CTFExchangeAbi, functionName: "setSafeFactory", args: [F] }).slice(0, 10)), "wiring: setSafeFactory goes to A");

  // WP8's /config checks: a missing field is PENDING, never a pass (Wave 2F).
  const A = getAddress("0x5CDb61BbEB1251637811776Dc336df5ae6893cE6");
  const B = getAddress("0xADdFC5A8e081398bC233f26A6616fa98B21F3F38");
  const w: Parameters<typeof apiConfigChecks>[1] = { A, B, F, active: "legacy" };
  const fork = { chainId: 11155111, rpcUrl: "http://127.0.0.1:8545" };
  const live = { ...fork, exchange: A, activeExchange: "legacy", exchanges: { legacy: A, erc1271: B }, safeFactory: F };
  const tally = (conf: unknown, ww = w) => {
    const cs = apiConfigChecks(conf, ww);
    const n = (s: CheckState) => cs.filter((c) => c.state === s).length;
    return { ok: n("ok"), fail: n("fail"), pending: n("pending"), code: exitCodeFor(n("fail"), n("pending")), cs };
  };
  const t1 = tally(live);
  check(t1.fail === 0 && t1.pending === 0 && t1.ok === 6 && t1.code === 0, "config: live WP9b /config → 6 ok, exit 0");
  const t2 = tally({ ...fork, exchange: A });
  check(t2.fail === 0 && t2.pending === 4 && t2.code === 3, "config: pre-WP9b /config (no exchanges/safeFactory/activeExchange) → 4 pending, exit 3, not 0");
  check(t2.cs.filter((c) => c.state === "pending").every((c) => /WP9b wiring not live/.test(c.label)), "config: pending lines name WP9b");
  check(tally({ ...live, exchanges: { legacy: A, erc1271: null } }).code === 1, "config: exchanges.erc1271 null → fail");
  check(tally({ ...live, exchanges: { legacy: A } }).pending === 1, "config: exchanges without erc1271 → pending");
  check(tally({ ...live, exchanges: null, safeFactory: null, activeExchange: null }).fail === 4, "config: browse-only fallback (nulls) → 4 fails");
  check(tally({ ...live, safeFactory: other }).code === 1, "config: safeFactory != F → fail");
  check(tally({ ...live, activeExchange: "erc1271" }).code === 1, "config: activeExchange differs from ChainConfig → fail");
  check(tally({ ...live, exchange: B }).code === 1, "config: /config.exchange is B while legacy is active → fail");
  check(tally({ ...live, exchange: B, activeExchange: "erc1271" }, { ...w, active: "erc1271" }).code === 0, "config: erc1271 active → /config.exchange must be B");
  check(tally({ ...live, rpcUrl: "https://sepolia.example/v3/KEY" }).code === 1, "config: API on a remote RPC → fail");
  check(tally({ ...live, chainId: 1 }).code === 1, "config: API on another chain → fail");
  check(tally(null).code === 1, "config: no JSON body → fail");
  check(exitCodeFor(0, 0) === 0 && exitCodeFor(2, 3) === 1 && exitCodeFor(0, 1) === 3, "exit codes: 0 ok, 1 failed, 3 pending");

  // CLI combinations.
  check(throws(() => parseArgs(["--new-factory", "--verify-only"]), /--new-factory goes only/), "args: --new-factory with --verify-only refused");
  check(throws(() => parseArgs(["--new-factory", "--redeploy-b"]), /--new-factory goes only/), "args: --new-factory with --redeploy-b refused");
  check(parseArgs(["--new-factory", "--dry-run"]).newFactory, "args: --new-factory with --dry-run accepted");
  check(throws(() => parseArgs(["--api", "http://api.verex.example"]), /loopback/), "args: non-loopback --api refused");

  // Redaction of forge output (throwaway value, hex any case and decimal).
  const fake = `0x${"ab".repeat(31)}cd`;
  const red = redact(`key=${fake.slice(2).toUpperCase()} dec=${BigInt(fake).toString(10)} ok`, [fake]);
  check(!red.toLowerCase().includes(fake.slice(2)) && !red.includes(BigInt(fake).toString(10)) && red.endsWith(" ok"), "redact: hex (any case) and decimal forms");

  console.log(`deploy-smart-wallets.ts self-test: ${passed} passed, ${failed} failed`);
  return failed;
}

if (process.argv[2] === "--self-test") {
  process.exit(selfTest() === 0 ? 0 : 1);
} else {
  main().catch((e) => {
    console.error(`\n❌ ${redact(errMsg(e), SECRETS)}`);
    process.exit(1);
  });
}
