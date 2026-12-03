// verex — fork guard for the TypeScript scripts (smart-wallets spec T16, §8 items 7 and 27,
// §8b item 22). The TypeScript twin of scripts/fork-guard.sh.
//
// Every script that SENDS anything to the local Sepolia fork runs `assertLocalFork` first.
// The fork shares chain id 11155111 with real Sepolia, and the contracts on it (exchange A,
// DM, EntryPoint, the Safe singletons) have code on real Sepolia too, so neither "the chain id
// is right" nor "the exchange has code" is a guard. All three checks must pass:
//   1. the whole RPC URL is a bare loopback origin, matched as a raw string against
//        ^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/?$
//      (no userinfo, path, query or fragment — 'http://evil.com#@127.0.0.1:8545' is refused
//      before any request);
//   2. eth_chainId == 0xaa36a7;
//   3. web3_clientVersion starts with "anvil/".
//
// It also reads the environment for these scripts, by name only. The scripts import nothing
// from src/ (spec §8 item 7), so src/env.ts is not available; `readEnv` keeps its precedence
// (shell, then <repo>/.env, then packages/api/.env) but returns only the names asked for and
// never touches process.env. It refuses VEREX_OPERATOR_KEY outright: that is the real Sepolia
// staging key, and nothing on the fork may sign with it (§8b item 22).
//
//   tsx scripts/lib/fork-guard.ts [rpc-url]   # live check, read-only; exit 0 = ok
//   tsx scripts/lib/fork-guard.ts --self-test # offline tests, no network
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseDotenvLine } from "dotenv";

export const FORK_CHAIN_ID = 11155111;
export const FORK_CHAIN_ID_HEX = "0xaa36a7";
export const DEFAULT_FORK_RPC = "http://127.0.0.1:8545";
/// Same rule as scripts/fork-guard.sh's FORK_GUARD_URL_RE. No `m` flag, so `$` is the end of
/// the whole string and an embedded newline is refused.
export const FORK_URL_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?\/?$/;

/// packages/api/scripts/lib → the verex repo root.
export const REPO_ROOT = resolve(__dirname, "../../../..");
export const API_DIR = resolve(__dirname, "../..");

export class ForkGuardError extends Error {
  constructor(message: string) {
    super(`fork guard: ${message}`);
    this.name = "ForkGuardError";
  }
}

export function isLoopbackForkUrl(url: string): boolean {
  return typeof url === "string" && FORK_URL_RE.test(url);
}

/// One JSON-RPC call, straight to `url`. Returns `result`; throws on an `error` member.
export async function forkRpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(5_000),
  });
  const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message ?? "JSON-RPC error"}`);
  return body.result;
}

export interface ForkInfo {
  rpcUrl: string;
  chainIdHex: string;
  clientVersion: string;
}

/// T16. Throws a ForkGuardError unless `url` is the local anvil Sepolia fork. Read-only (two
/// calls). The refused URL is never echoed: a remote RPC URL often carries an API key.
/// `rpc` is injectable for the offline self-test.
export async function assertLocalFork(
  url: string,
  rpc: (method: string) => Promise<unknown> = (m) => forkRpc(url, m),
): Promise<ForkInfo> {
  if (!isLoopbackForkUrl(url)) {
    throw new ForkGuardError(
      "the RPC URL is not a bare loopback origin (http(s)://127.0.0.1, localhost or [::1], an " +
        "optional :port and '/'; no userinfo, path, query or fragment) — refusing to send",
    );
  }
  let chain: unknown;
  try {
    chain = await rpc("eth_chainId");
  } catch (e) {
    throw new ForkGuardError(`no answer to eth_chainId (is anvil :8545 up?): ${(e as Error).message}`);
  }
  if (typeof chain !== "string" || chain.toLowerCase() !== FORK_CHAIN_ID_HEX) {
    throw new ForkGuardError(`eth_chainId is ${String(chain)}, expected ${FORK_CHAIN_ID_HEX} (Sepolia fork)`);
  }
  let version: unknown;
  try {
    version = await rpc("web3_clientVersion");
  } catch (e) {
    throw new ForkGuardError(`no answer to web3_clientVersion: ${(e as Error).message}`);
  }
  if (typeof version !== "string" || !version.startsWith("anvil/")) {
    throw new ForkGuardError(`web3_clientVersion is '${String(version)}', not anvil/* — refusing to send`);
  }
  return { rpcUrl: url, chainIdHex: chain.toLowerCase(), clientVersion: version };
}

/// The API side of the guard. Market creation, resolution and the MM re-quote are signed by the
/// API (:4000), not by the script, so the script's own assertLocalFork is not enough: the API
/// must be on the fork too. Takes the body of the API's GET /config and returns why it is not
/// the fork (chainId 11155111 and a bare loopback rpcUrl), or null when it is. The rpcUrl is
/// never echoed: a remote RPC URL often carries an API key.
export function apiForkProblem(config: unknown): string | null {
  if (!config || typeof config !== "object") return "GET /config returned no JSON object";
  const c = config as { chainId?: unknown; rpcUrl?: unknown };
  if (c.chainId !== FORK_CHAIN_ID) return `the API's /config.chainId is ${JSON.stringify(c.chainId) ?? "missing"}, expected ${FORK_CHAIN_ID}`;
  if (typeof c.rpcUrl !== "string" || !isLoopbackForkUrl(c.rpcUrl)) {
    return "the API's /config.rpcUrl is not a bare loopback origin (http(s)://127.0.0.1, localhost or [::1]) — it is not on the local fork";
  }
  return null;
}

// ── Environment, by name only ───────────────────────────────────────────────

/// Names no fork script may read. VEREX_OPERATOR_KEY is the real Sepolia staging operator key.
const NEVER_READ = new Set(["VEREX_OPERATOR_KEY"]);

/// The env files, highest precedence first after the shell (same order as src/env.ts).
export const ENV_FILES = [resolve(REPO_ROOT, ".env"), resolve(API_DIR, ".env")];

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/// The value of `name` in one dotenv file, or undefined. Only the matching lines are parsed, so
/// no other value in the file is ever materialised. The last line wins, as in dotenv.
function valueInFile(path: string, name: string): string | undefined {
  if (!existsSync(path)) return undefined;
  let found: string | undefined;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = ENV_LINE.exec(line);
    if (m && m[1] === name) found = parseDotenvLine(line)[name];
  }
  return found;
}

/// Reads exactly `names`: the shell environment first, then <repo>/.env, then
/// packages/api/.env. Empty strings count as unset. Never writes process.env.
export function readEnv<N extends string>(names: readonly N[], files: readonly string[] = ENV_FILES): Record<N, string | undefined> {
  const out = {} as Record<N, string | undefined>;
  for (const name of names) {
    if (NEVER_READ.has(name)) {
      throw new ForkGuardError(`${name} must never be read by a fork script (spec §8b item 22)`);
    }
    let value: string | undefined = process.env[name] || undefined;
    for (const file of files) {
      if (value !== undefined) break;
      value = valueInFile(file, name) || undefined;
    }
    out[name] = value?.trim() || undefined;
  }
  return out;
}

/// A 0x + 64-hex private key, checked without echoing it.
export function isPrivateKeyHex(value: string | undefined): value is `0x${string}` {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}

// ── Self-test (offline) ─────────────────────────────────────────────────────

async function selfTest(): Promise<number> {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  let passed = 0;
  let failed = 0;
  const check = (ok: boolean, label: string) => {
    if (ok) passed++;
    else failed++;
    console.log(`${ok ? "ok  " : "FAIL"}  ${label}`);
  };

  // The same table as scripts/fork-guard.sh --self-test.
  const accept = [
    "http://127.0.0.1:8545",
    "http://127.0.0.1:8545/",
    "https://127.0.0.1:8545",
    "http://127.0.0.1",
    "http://localhost:8545",
    "http://localhost:8545/",
    "http://[::1]:8545",
  ];
  const refuse = [
    "http://evil.com#@127.0.0.1:8545",
    "http://evil.com?x=@127.0.0.1:8545",
    "http://evil.com/#@127.0.0.1:8545",
    "http://evil.com/?x=@127.0.0.1:8545",
    "http://127.0.0.1:8545#@evil.com",
    "http://127.0.0.1:8545?x=@evil.com",
    "http://127.0.0.1:8545/#frag",
    "http://127.0.0.1:8545/?x=1",
    "http://127.0.0.1@evil.example.com:8545",
    "http://user@127.0.0.1:8545",
    "http://user:pw@127.0.0.1:8545",
    "http://evil.com\\@127.0.0.1:8545",
    "http://127.0.0.1:8545@evil.example",
    "http://127.0.0.1.evil.example:8545",
    "http://localhost.evil.example:8545",
    "http://127.0.0.1:8545/rpc",
    "http://127.0.0.1%2f@evil.example",
    "http://127.0.0.2:8545",
    "http://127.1:8545",
    "http://2130706433:8545",
    "http://0x7f000001:8545",
    "http://[::ffff:127.0.0.1]:8545",
    "http://[::1]@evil.example:8545",
    "http://127.0.0.1:",
    "http://127.0.0.1:8545:80",
    "http://{127.0.0.1,evil.example}:8545",
    "https://ethereum-sepolia-rpc.publicnode.com",
    "ws://127.0.0.1:8545",
    "127.0.0.1:8545",
    " http://127.0.0.1:8545",
    "http://127.0.0.1:8545 ",
    "http://127.0.0.1:8545\nhttp://evil.example",
    "http://127.0.0.1:8545\n",
    "",
  ];
  for (const u of accept) check(isLoopbackForkUrl(u), `accept ${JSON.stringify(u)}`);
  for (const u of refuse) check(!isLoopbackForkUrl(u), `refuse ${JSON.stringify(u)}`);

  // assertLocalFork through a stubbed RPC: the bad URLs never reach it.
  const stub = (answers: Record<string, unknown>) => {
    const calls: string[] = [];
    const fn = async (m: string) => {
      calls.push(m);
      if (!(m in answers)) throw new Error("no answer");
      return answers[m];
    };
    return { fn, calls };
  };
  const anvil = { eth_chainId: "0xaa36a7", web3_clientVersion: "anvil/v1.6.0" };
  const rejects = async (p: Promise<unknown>, re: RegExp) => {
    try {
      await p;
      return false;
    } catch (e) {
      return e instanceof ForkGuardError && re.test(e.message);
    }
  };
  for (const u of ["http://evil.com#@127.0.0.1:8545", "http://evil.com?x=@127.0.0.1:8545"]) {
    const s = stub(anvil);
    const ok = (await rejects(assertLocalFork(u, s.fn), /not a bare loopback/)) && s.calls.length === 0;
    check(ok, `guard refuses ${u} with no request`);
  }
  {
    const s = stub(anvil);
    const info = await assertLocalFork("http://127.0.0.1:8545", s.fn);
    check(info.clientVersion === "anvil/v1.6.0" && s.calls.length === 2, "guard passes the stubbed anvil (control)");
  }
  {
    const s = stub({ eth_chainId: "0xAA36A7", web3_clientVersion: "anvil/v1.6.0" });
    check((await assertLocalFork("http://127.0.0.1:8545", s.fn)).chainIdHex === "0xaa36a7", "chain id compared case-insensitively");
  }
  check(
    await rejects(assertLocalFork("http://127.0.0.1:8545", stub({ eth_chainId: "0x7a69", web3_clientVersion: "anvil/v1.6.0" }).fn), /eth_chainId is 0x7a69/),
    "guard refuses chain 0x7a69",
  );
  check(
    await rejects(assertLocalFork("http://127.0.0.1:8545", stub({ eth_chainId: "0xaa36a7", web3_clientVersion: "Geth/v1.14" }).fn), /not anvil/),
    "guard refuses a non-anvil client (real Sepolia node)",
  );
  check(await rejects(assertLocalFork("http://127.0.0.1:8545", stub({}).fn), /no answer to eth_chainId/), "guard refuses a silent node");

  // apiForkProblem: the API's own /config must be the Sepolia fork on a loopback RPC.
  check(apiForkProblem({ chainId: 11155111, rpcUrl: "http://127.0.0.1:8545" }) === null, "api guard: fork /config accepted");
  check(apiForkProblem({ chainId: 11155111, rpcUrl: "http://localhost:8545/" }) === null, "api guard: localhost accepted");
  check(/chainId is 1,/.test(apiForkProblem({ chainId: 1, rpcUrl: "http://127.0.0.1:8545" }) ?? ""), "api guard: mainnet chainId refused");
  check(/chainId is "11155111"/.test(apiForkProblem({ chainId: "11155111", rpcUrl: "http://127.0.0.1:8545" }) ?? ""), "api guard: a string chainId refused");
  check(/chainId is missing/.test(apiForkProblem({ rpcUrl: "http://127.0.0.1:8545" }) ?? ""), "api guard: no chainId refused");
  for (const rpcUrl of ["https://sepolia.infura.io/v3/KEY", "http://evil.com#@127.0.0.1:8545", "http://127.0.0.1:8545/rpc", undefined, 8545]) {
    const p = apiForkProblem({ chainId: 11155111, rpcUrl });
    check(p !== null && /not a bare loopback/.test(p) && !p.includes("KEY") && !p.includes("evil"), `api guard: rpcUrl ${JSON.stringify(rpcUrl)} refused, not echoed`);
  }
  for (const body of [null, undefined, "x", 42]) check(apiForkProblem(body) === "GET /config returned no JSON object", `api guard: body ${JSON.stringify(body)} refused`);

  // readEnv: precedence, last line wins, quotes, the refused name, nothing else materialised.
  const dir = mkdtempSync(resolve(tmpdir(), "verex-fork-guard-"));
  try {
    const root = resolve(dir, "root.env");
    const api = resolve(dir, "api.env");
    writeFileSync(root, "A_NAME=root-a\n# comment\nexport B_NAME='root b'\nA_NAME=root-a-2\nEMPTY=\n");
    writeFileSync(api, "B_NAME=api-b\nC_NAME=\"api c\" # trailing\nEMPTY=api-empty\n");
    const prevShell = process.env.FG_SELFTEST_SHELL;
    process.env.FG_SELFTEST_SHELL = "from-shell";
    const env = readEnv(["A_NAME", "B_NAME", "C_NAME", "EMPTY", "MISSING", "FG_SELFTEST_SHELL"], [root, api]);
    if (prevShell === undefined) delete process.env.FG_SELFTEST_SHELL;
    else process.env.FG_SELFTEST_SHELL = prevShell;
    check(env.A_NAME === "root-a-2", "readEnv: last line wins inside a file");
    check(env.B_NAME === "root b", "readEnv: the repo-root file beats packages/api/.env, export prefix and quotes");
    check(env.C_NAME === "api c", "readEnv: falls through to packages/api/.env, strips the comment");
    check(env.EMPTY === "api-empty", "readEnv: an empty value counts as unset");
    check(env.MISSING === undefined, "readEnv: a missing name is undefined");
    check(env.FG_SELFTEST_SHELL === "from-shell", "readEnv: the shell beats both files");
    let refused = false;
    try {
      readEnv(["VEREX_OPERATOR_KEY"], [root, api]);
    } catch (e) {
      refused = e instanceof ForkGuardError;
    }
    check(refused, "readEnv refuses VEREX_OPERATOR_KEY");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  check(isPrivateKeyHex(`0x${"ab".repeat(32)}`) && !isPrivateKeyHex("0x1234") && !isPrivateKeyHex(undefined), "isPrivateKeyHex");

  console.log(`fork-guard.ts self-test: ${passed} passed, ${failed} failed`);
  return failed;
}

if (require.main === module) {
  const arg = process.argv[2];
  (async () => {
    if (arg === "--self-test") {
      process.exit((await selfTest()) === 0 ? 0 : 1);
    }
    const url = arg || readEnv(["VEREX_RPC_URL"]).VEREX_RPC_URL || DEFAULT_FORK_RPC;
    const info = await assertLocalFork(url);
    console.log(`✓ fork guard: ${info.rpcUrl} is ${info.clientVersion}, chain ${info.chainIdHex}`);
  })().catch((e) => {
    console.error(`❌ ${(e as Error).message}`);
    process.exit(1);
  });
}
