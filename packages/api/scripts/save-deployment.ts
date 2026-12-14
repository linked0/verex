// One-off helper for the deploy runbook (docs/runbooks/deploy.md §2 and §11):
// records a just-deployed backbone's addresses into
// packages/contracts/deployments.json — the committed per-environment
// manifest seed.ts reads when VEREX_DEPLOY_TARGET=staging|prod|devnet. Reads the
// addresses from forge's own broadcast artifact (the `returns` block of
// DeployCTF.s.sol's run-latest.json) instead of asking you to copy-paste
// them, so a typo'd or stale address can't enter the manifest.
//
// --smart-wallets (devnet redeploy, runbook §11): instead reads
// DeploySmartWallets.s.sol's run-latest.json and adds exchange B, SafeApprovals
// and the Safe factory to the target's EXISTING entry as `exchange1271`,
// `safeApprovals` and `safeFactory`. It refuses unless that broadcast's
// SafeApprovals was built for this entry's jUSD, CTF and exchange A, so a
// smart-wallet set can't be filed under the wrong backbone.
//
// Run it IMMEDIATELY after the forge deploy: run-latest.json is per chain id,
// and staging/prod share Sepolia — the next deploy on the same chain overwrites
// it, so "latest" is only guaranteed to be yours right after you deployed.
//
// Loads packages/api/.env itself (same as the other helpers here); chain id
// comes from $VEREX_CHAIN_ID there or in your shell (the shell wins).
//
//   pnpm --filter @verex/api save-deployment staging
//   pnpm --filter @verex/api save-deployment prod
//   pnpm --filter @verex/api save-deployment devnet                   # after DeployCTF
//   pnpm --filter @verex/api save-deployment devnet --smart-wallets   # after DeploySmartWallets

import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve as pathResolve } from "node:path";

const CONTRACTS_DIR = pathResolve(__dirname, "../../contracts");
const DEPLOYMENTS_PATH = pathResolve(CONTRACTS_DIR, "deployments.json");
const DEVNET_CHAIN_ID = 313370;
/// Fields written by --smart-wallets. They are bound to one exchange A (SafeApprovals
/// approves A and B inside every new Safe; A.setSafeFactory points at F), so a new
/// backbone drops them.
const SMART_WALLET_FIELDS = ["exchange1271", "safeApprovals", "safeFactory"] as const;

const target = process.argv[2];
const flags = process.argv.slice(3);
const smartWallets = flags.includes("--smart-wallets");
if (target === "test") {
  console.error("target 'test' was renamed to 'staging' (2026-07-28) — use: save-deployment staging");
  process.exit(1);
}
if (
  (target !== "staging" && target !== "prod" && target !== "devnet") ||
  flags.some((f) => f !== "--smart-wallets")
) {
  console.error(
    "Usage: pnpm --filter @verex/api save-deployment <staging|prod|devnet> [--smart-wallets]\n" +
      "('local' is never recorded — anvil backbones are throwaway)",
  );
  process.exit(1);
}

const chainId = Number(process.env.VEREX_CHAIN_ID ?? NaN);
if (!Number.isFinite(chainId) || chainId === 31337) {
  console.error(
    `VEREX_CHAIN_ID must point at the real chain you deployed to ` +
      `(got ${process.env.VEREX_CHAIN_ID ?? "unset"}).`,
  );
  process.exit(1);
}
// The devnet entry is the only one on 313370, and only the devnet entry may be.
if ((target === "devnet") !== (chainId === DEVNET_CHAIN_ID)) {
  console.error(
    `target '${target}' does not go with VEREX_CHAIN_ID=${chainId}: ` +
      `'devnet' is chain ${DEVNET_CHAIN_ID}, staging/prod are not.`,
  );
  process.exit(1);
}

interface RunLatest {
  returns?: Record<string, { value?: string }>;
  transactions?: { transactionType?: string; contractName?: string | null; arguments?: string[] | null }[];
}

function readRun(script: string): RunLatest {
  const runPath = pathResolve(CONTRACTS_DIR, `broadcast/${script}/${chainId}/run-latest.json`);
  try {
    return JSON.parse(readFileSync(runPath, "utf8")) as RunLatest;
  } catch {
    console.error(`Could not read ${runPath} — run the ${script} forge script with --broadcast first.`);
    process.exit(1);
  }
}

function addrFrom(run: RunLatest, script: string, name: string): string {
  const v = run.returns?.[name]?.value;
  if (!v || !/^0x[0-9a-fA-F]{40}$/.test(v)) {
    console.error(
      `Broadcast artifact has no '${name}' address in its returns — was ` +
        `run-latest.json written by ${script}?`,
    );
    process.exit(1);
  }
  return v;
}

const same = (a: unknown, b: unknown) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

let manifest: Record<string, Record<string, unknown>> = {};
try {
  manifest = JSON.parse(readFileSync(DEPLOYMENTS_PATH, "utf8"));
} catch {
  // first entry ever — start a fresh manifest
}
const prior = manifest[target];

let entry: Record<string, unknown>;
if (smartWallets) {
  entry = smartWalletEntry();
} else {
  entry = backboneEntry();
}

manifest[target] = entry;
writeFileSync(DEPLOYMENTS_PATH, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`Wrote '${target}' to ${DEPLOYMENTS_PATH}:`);
console.log(JSON.stringify(entry, null, 2));
console.log("\nReview the diff and commit deployments.json — the seed reads it from git.");

function backboneEntry(): Record<string, unknown> {
  const script = "DeployCTF.s.sol";
  const run = readRun(script);
  const next: Record<string, unknown> = {
    chainId,
    jusd: addrFrom(run, script, "jusd"),
    ctf: addrFrom(run, script, "ctf"),
    exchange: addrFrom(run, script, "exchange"),
  };

  // The UMA adapter is written by a different script (save-uma-adapter.ts) into
  // this same entry, so a plain overwrite here would silently erase it. Whether
  // it survives depends on the CTF: the adapter's constructor binds it to one
  // ConditionalTokens, so it only remains valid if this deploy landed on the same
  // one. A new CTF makes the recorded adapter meaningless — drop it loudly rather
  // than carry an address that now points into a different backbone.
  if (prior?.umaAdapter) {
    if (prior.ctf === next.ctf) {
      next.umaAdapter = prior.umaAdapter;
      next.umaOracle = prior.umaOracle;
    } else {
      console.warn(
        `! dropping umaAdapter ${prior.umaAdapter} — it is bound to the previous ` +
          `ConditionalTokens (${prior.ctf}), not the one just deployed (${next.ctf}).\n` +
          `  Redeploy it: forge script script/DeployUmaAdapter.s.sol … then save-uma-adapter ${target}.`,
      );
    }
  }

  // Same reasoning for the smart-wallet set: it belongs to one exchange A.
  // Re-saving the same broadcast keeps it; a new backbone drops it loudly.
  if (prior && SMART_WALLET_FIELDS.some((k) => prior[k])) {
    if (same(prior.exchange, next.exchange)) {
      for (const k of SMART_WALLET_FIELDS) if (prior[k]) next[k] = prior[k];
    } else {
      console.warn(
        `! dropping ${SMART_WALLET_FIELDS.join("/")} — they are bound to the previous exchange ` +
          `(${prior.exchange}), not the one just deployed (${next.exchange}).\n` +
          `  Deploy them again (DeploySmartWallets.s.sol), then: save-deployment ${target} --smart-wallets`,
      );
    }
  }
  return next;
}

function smartWalletEntry(): Record<string, unknown> {
  if (!prior) {
    console.error(`no '${target}' entry in deployments.json — record the backbone first: save-deployment ${target}`);
    process.exit(1);
  }
  if (prior.chainId !== chainId) {
    console.error(`deployments.json '${target}' is for chain ${prior.chainId}, but VEREX_CHAIN_ID=${chainId}`);
    process.exit(1);
  }
  const script = "DeploySmartWallets.s.sol";
  const run = readRun(script);
  const exchange1271 = addrFrom(run, script, "exchangeB");
  const safeApprovals = addrFrom(run, script, "approvals");
  const safeFactory = addrFrom(run, script, "factory");

  // SafeApprovals' constructor is (jusd, ctf, exA, exB): the one place in the
  // broadcast that names the backbone this set was built for. A stale
  // run-latest.json from another backbone on this chain fails here.
  const created = (run.transactions ?? []).find(
    (t) => t.transactionType === "CREATE" && t.contractName === "SafeApprovals",
  );
  const args = created?.arguments ?? [];
  if (args.length !== 4) {
    console.error(`${script}'s run-latest.json has no SafeApprovals CREATE with its 4 constructor arguments.`);
    process.exit(1);
  }
  const want: [string, unknown][] = [
    ["jusd", prior.jusd],
    ["ctf", prior.ctf],
    ["exchange A", prior.exchange],
    ["exchange B", exchange1271],
  ];
  const mismatch = want.filter(([, v], i) => !same(args[i], v));
  if (mismatch.length > 0) {
    console.error(
      `refusing: this smart-wallet broadcast was built for another backbone — SafeApprovals(${args.join(", ")}) ` +
        `does not match '${target}' (${mismatch.map(([n, v]) => `${n} ${v}`).join(", ")}).`,
    );
    process.exit(1);
  }
  return { ...prior, exchange1271, safeApprovals, safeFactory };
}
