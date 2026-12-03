// verex — throwaway markets for the smart-wallets e2e scripts (spec §8 item 8, §8c items 3–4).
//
// The e2e scripts (WP11–WP14) never trade on, resolve or redeem jay's markets. They create
// their own through the API's normal path, `POST /market-groups` (operator-resolved, never
// UMA), with a title that slugifies to the prefix `e2e-sw-`, wait for the CREATE_GROUP job,
// and check that every new member's YES/NO pair is registered on exchange A and, once it is
// deployed, on exchange B. Resolution goes through `resolveE2eMarket`, which refuses any slug
// without the prefix before it sends a request.
//
// OPERATOR KEY (pre-existing, spec §8c item 4, §8b item 27): every createE2eMarket and
// resolveE2eMarket makes the API on :4000 sign operator transactions on the fork with
// VEREX_OPERATOR_KEY (CREATE_GROUP: prepareCondition, split, registerToken on A and B; RESOLVE:
// reportPayouts). That is the real Sepolia staging key. This module never signs anything
// itself, but it triggers those signatures, so WP14 keeps e2e markets to the minimum: pass
// `reuse: true` to get an existing OPEN e2e market of the same tag instead of a new one.
//
// Guards, all before the first request that makes the API sign:
//   1. the script's own fork guard on its RPC (T16, assertLocalFork);
//   2. GET /config: the API itself must report chainId 11155111 and a bare loopback rpcUrl
//      (apiForkProblem), since the API, not this script, sends the transactions;
//   3. the API URL is a bare loopback origin;
//   4. resolve: the slug (and winnerSlug) must start with `e2e-sw-`.
//
// It imports nothing from src/ (spec §8 item 7): it talks to the API over HTTP and reads the
// exchange registry over the RPC. Usage from an e2e script:
//
//   import { createE2eMarket, resolveE2eMarket } from "./lib/e2e-market";
//   const m = await createE2eMarket({ tag: "safe", reuse: true });  // binary Yes/No
//   const [member] = m.members;                                     // yesTokenId, conditionId…
//   …
//   await resolveE2eMarket({ slug: m.slug, outcome: "Yes" });
//
//   tsx scripts/lib/e2e-market.ts --self-test   # offline tests (stubbed API and registry)
//   tsx scripts/lib/e2e-market.ts --ensure jw    # an OPEN e2e-sw-jw binary (reuse: true), as JSON
import { createPublicClient, getAddress, http, isAddress, type Address, type Hex } from "viem";
import { CTFExchangeAbi } from "@verex/sdk";
import { apiForkProblem, assertLocalFork, DEFAULT_FORK_RPC, isLoopbackForkUrl } from "./fork-guard";

export const E2E_SLUG_PREFIX = "e2e-sw-";
export const DEFAULT_API = "http://127.0.0.1:4000";
/// group-create.ts: the API keeps the first 60 characters of the slugified title.
const API_SLUG_MAX = 60;
/// A reused market must stay open for trading at least this long (book.ts refuses orders after
/// closesAt).
const REUSE_MIN_OPEN_MS = 3_600_000;

export class E2eMarketError extends Error {
  constructor(message: string) {
    super(`e2e-market: ${message}`);
    this.name = "E2eMarketError";
  }
}

// ── Slugs ───────────────────────────────────────────────────────────────────

/// The API's slugify (packages/api/src/group-create.ts), copied because scripts may not import
/// src/. The self-test pins its behaviour; if group-create.ts changes it, update this copy.
export function slugifyLikeApi(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, API_SLUG_MAX) || "market"
  );
}

/// The tag as it appears in the slug and title: [a-z0-9-], at most 24 characters.
export function cleanE2eTag(tag: string): string {
  const clean = slugifyLikeApi(tag).slice(0, 24).replace(/-+$/g, "");
  if (!clean || clean === "market") throw new E2eMarketError(`tag ${JSON.stringify(tag)} has no [a-z0-9] characters`);
  return clean;
}

/// A creation title whose slug is `e2e-sw-<tag>-<stamp>`. The stamp (base-36 milliseconds)
/// keeps reruns apart, and the API adds `-2`, `-3`… on a clash anyway.
export function e2eTitle(tag: string, now: Date = new Date()): string {
  return `e2e-sw ${cleanE2eTag(tag)} ${now.getTime().toString(36)}`;
}

export function isE2eSlug(slug: unknown): slug is string {
  return typeof slug === "string" && slug.startsWith(E2E_SLUG_PREFIX) && /^[a-z0-9-]+$/.test(slug) && slug.length > E2E_SLUG_PREFIX.length;
}

/// Throws unless `slug` is an e2e market's slug. Every resolve or cleanup path calls this
/// before it sends anything, so jay's markets can't be touched by mistake.
export function assertE2eSlug(slug: unknown, what = "slug"): asserts slug is string {
  if (!isE2eSlug(slug)) {
    throw new E2eMarketError(`refusing ${what} ${JSON.stringify(slug)}: e2e scripts may only touch '${E2E_SLUG_PREFIX}' markets`);
  }
}

/// The API URL, checked to be a bare loopback origin and without a trailing slash.
function apiBase(api: string | undefined): string {
  const a = api ?? DEFAULT_API;
  if (!isLoopbackForkUrl(a)) throw new E2eMarketError("the API URL must be a bare loopback origin, e.g. http://127.0.0.1:4000");
  return a.replace(/\/$/, "");
}

// ── Injectable edges (the self-test stubs these) ────────────────────────────

export interface E2eDeps {
  fetch?: typeof fetch;
  /// `exchange.registry(tokenId)` → [complement, conditionId].
  readRegistry?: (exchange: Address, tokenId: bigint) => Promise<readonly [bigint, Hex]>;
  /// The T16 guard; the default is assertLocalFork(rpc).
  assertFork?: (rpc: string) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  /// Milliseconds since the epoch, for timeouts and the reuse window.
  now?: () => number;
}

function edges(deps: E2eDeps | undefined, rpc: string) {
  const f = deps?.fetch ?? fetch;
  let pc: ReturnType<typeof createPublicClient> | undefined;
  return {
    fetch: f,
    readRegistry:
      deps?.readRegistry ??
      (async (exchange: Address, tokenId: bigint) => {
        pc ??= createPublicClient({ transport: http(rpc) });
        return pc.readContract({ address: exchange, abi: CTFExchangeAbi, functionName: "registry", args: [tokenId] });
      }),
    assertFork: deps?.assertFork ?? ((url: string) => assertLocalFork(url)),
    sleep: deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    now: deps?.now ?? (() => Date.now()),
  };
}

type Edges = ReturnType<typeof edges>;

async function apiJson(f: typeof fetch, api: string, path: string, init?: { method: string; body: unknown }): Promise<{ status: number; body: any }> {
  const res = await f(`${api}${path}`, {
    method: init?.method ?? "GET",
    headers: init ? { "content-type": "application/json" } : undefined,
    body: init ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let body: any;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  return { status: res.status, body };
}

// ── API calls ───────────────────────────────────────────────────────────────

export interface ExchangePair {
  legacy: Address;
  erc1271: Address | null;
}

/// GET /config, and refuse unless the API itself runs on the local Sepolia fork: chainId
/// 11155111 and a bare loopback rpcUrl (fork-guard's apiForkProblem). The API, not this
/// script, signs the market's transactions. Returns the /config body.
export async function assertApiOnFork(api = DEFAULT_API, deps?: E2eDeps): Promise<Record<string, any>> {
  const base = apiBase(api);
  const { fetch: f } = edges(deps, DEFAULT_FORK_RPC);
  const { status, body } = await apiJson(f, base, "/config");
  if (status !== 200) throw new E2eMarketError(`GET /config answered ${status}`);
  const problem = apiForkProblem(body);
  if (problem) throw new E2eMarketError(`refusing: ${problem}`);
  return body;
}

/// The exchanges in a /config body: `exchanges.{legacy, erc1271}` once WP9b's fields are live,
/// otherwise `exchange` as the legacy one (only A exists for an API without those fields).
export function exchangesFromConfig(body: any): ExchangePair {
  const legacy = body?.exchanges?.legacy ?? (body?.exchanges ? undefined : body?.exchange);
  if (!isAddress(legacy ?? "")) throw new E2eMarketError("/config has no legacy exchange address");
  const b = body.exchanges?.erc1271;
  return { legacy: getAddress(legacy), erc1271: b && isAddress(b) ? getAddress(b) : null };
}

/// The exchanges from `/config`, after the same API fork check.
export async function readExchanges(api = DEFAULT_API, deps?: E2eDeps): Promise<ExchangePair> {
  return exchangesFromConfig(await assertApiOnFork(api, deps));
}

export interface JobRow {
  id: string;
  type: string;
  status: "PENDING" | "RUNNING" | "CONFIRMED" | "FAILED";
  result: any;
  attempts: number;
}

/// Polls `GET /jobs/:id` until CONFIRMED (returned) or FAILED (thrown), or the timeout.
export async function waitForJob(
  jobId: string,
  opts: { api?: string; timeoutMs?: number; intervalMs?: number; deps?: E2eDeps } = {},
): Promise<JobRow> {
  const api = apiBase(opts.api);
  const e = edges(opts.deps, DEFAULT_FORK_RPC);
  const deadline = e.now() + (opts.timeoutMs ?? 180_000);
  for (;;) {
    const { status, body } = await apiJson(e.fetch, api, `/jobs/${encodeURIComponent(jobId)}`);
    if (status === 200 && body?.status === "CONFIRMED") return body as JobRow;
    if (status === 200 && body?.status === "FAILED") {
      throw new E2eMarketError(`job ${jobId} (${body.type}) FAILED: ${JSON.stringify(body.result)?.slice(0, 400)}`);
    }
    if (status !== 200) throw new E2eMarketError(`GET /jobs/${jobId} answered ${status}: ${JSON.stringify(body)?.slice(0, 200)}`);
    if (e.now() >= deadline) throw new E2eMarketError(`job ${jobId} still ${body?.status} after ${opts.timeoutMs ?? 180_000} ms`);
    await e.sleep(opts.intervalMs ?? 1_000);
  }
}

export interface E2eMarketMember {
  slug: string;
  label: string;
  questionId: Hex;
  conditionId: Hex;
  yesTokenId: bigint;
  noTokenId: bigint;
}

export interface E2eMarket {
  /// The market slug for a binary, the group slug for a group.
  slug: string;
  kind: "binary" | "group";
  title: string;
  /// The CREATE_GROUP job, or null for a reused market (its job is not looked up).
  jobId: string | null;
  /// True when `reuse` found an existing OPEN market and nothing was created.
  reused: boolean;
  members: E2eMarketMember[];
  exchanges: ExchangePair;
  /// Where every member's YES/NO pair was found registered.
  registeredOn: { legacy: true; erc1271: boolean | null };
}

export interface CreateE2eMarketOptions {
  /// Short label for the slug, e.g. "7702", "safe", "4337", "four-maker".
  tag: string;
  /// ["Yes","No"] (the default) makes a standalone binary; anything else makes a group.
  outcomes?: string[];
  /// jUSD of operator inventory per outcome (the API's own bounds apply).
  liquidityPerOutcome?: number;
  /// Default: seven days from now. Only the UI uses it; resolution doesn't wait for it.
  closesAt?: Date;
  category?: string;
  api?: string;
  rpc?: string;
  /// Default: the exchanges in the API's /config.
  exchanges?: ExchangePair;
  /// Require registration on B. Default: true whenever B is known.
  requireErc1271?: boolean;
  /// Return the newest existing OPEN `e2e-sw-<tag>-*` market with the same outcomes (still open
  /// for trading at least an hour, registered as required) instead of creating one. Creates
  /// only when none qualifies. Default false. Every creation makes the API sign with the
  /// operator key (§8c item 4), so WP14 passes true.
  reuse?: boolean;
  timeoutMs?: number;
  deps?: E2eDeps;
}

/// Throws unless `tokenId` ↔ `complement` are registered under `conditionId` on `exchange`.
async function assertRegistered(
  readRegistry: Edges["readRegistry"],
  exchange: Address,
  name: string,
  m: E2eMarketMember,
): Promise<void> {
  for (const [token, complement] of [
    [m.yesTokenId, m.noTokenId],
    [m.noTokenId, m.yesTokenId],
  ] as const) {
    const [c, cid] = await readRegistry(exchange, token);
    if (c === 0n) throw new E2eMarketError(`${m.slug}: token ${token} is not registered on ${name} ${exchange}`);
    if (c !== complement || cid.toLowerCase() !== m.conditionId.toLowerCase()) {
      throw new E2eMarketError(`${m.slug}: ${name} ${exchange} has token ${token} registered as (${c}, ${cid}), expected (${complement}, ${m.conditionId})`);
    }
  }
}

/// Every member must be registered on A; on B too when B is known and `requireB`.
async function checkRegistration(
  readRegistry: Edges["readRegistry"],
  exchanges: ExchangePair,
  members: E2eMarketMember[],
  requireB: boolean,
): Promise<E2eMarket["registeredOn"]> {
  for (const m of members) await assertRegistered(readRegistry, exchanges.legacy, "exchange A", m);
  let onB: boolean | null = null;
  if (exchanges.erc1271) {
    try {
      for (const m of members) await assertRegistered(readRegistry, exchanges.erc1271, "exchange B", m);
      onB = true;
    } catch (err) {
      if (requireB) {
        throw new E2eMarketError(
          `${(err as Error).message.replace(/^e2e-market: /, "")} — new markets must be registered on B too (WP9b's market-create/group-create change)`,
        );
      }
      onB = false;
    }
  }
  return { legacy: true, erc1271: onB };
}

function memberFrom(row: any): E2eMarketMember {
  if (!row || typeof row.slug !== "string") throw new E2eMarketError("market row without a slug");
  const hex32 = (v: unknown, what: string): Hex => {
    if (typeof v !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw new E2eMarketError(`${row.slug}: bad ${what}`);
    return v as Hex;
  };
  return {
    slug: row.slug,
    label: row.groupLabel ?? "Yes/No",
    questionId: hex32(row.questionId, "questionId"),
    conditionId: hex32(row.conditionId, "conditionId"),
    yesTokenId: BigInt(row.yesTokenId),
    noTokenId: BigInt(row.noTokenId),
  };
}

/// group-create.ts's rule: exactly Yes/No (any case) is a standalone binary.
function isBinaryOutcomes(labels: string[]): boolean {
  return labels.length === 2 && labels.map((l) => l.trim().toLowerCase()).sort().join(",") === "no,yes";
}

/// `reuse`: the newest OPEN market an earlier createE2eMarket made with this tag and these
/// outcomes, still open for trading at least an hour and registered as required. A group
/// qualifies only when every member does too: OPEN, operator-resolved, open long enough. Reads
/// only.
async function findReusable(
  e: Edges,
  api: string,
  o: { cleanTag: string; outcomes: string[]; exchanges: ExchangePair; requireB: boolean },
): Promise<E2eMarket | null> {
  // The exact title createE2eMarket writes, and its slug (the API may append -2, -3…).
  const titleRe = new RegExp(`^e2e-sw ${o.cleanTag} [0-9a-z]+$`);
  const slugPrefix = `${E2E_SLUG_PREFIX}${o.cleanTag}-`;
  const q = encodeURIComponent(`e2e-sw ${o.cleanTag} `);
  const openLongEnough = (closesAt: unknown) => typeof closesAt === "string" && Date.parse(closesAt) > e.now() + REUSE_MIN_OPEN_MS;
  const ours = (r: any) => r?.status === "OPEN" && isE2eSlug(r.slug) && r.slug.startsWith(slugPrefix) && titleRe.test(r.title ?? "") && openLongEnough(r.closesAt);

  type Candidate = { slug: string; title: string; kind: "binary" | "group"; createdAt: number; members: E2eMarketMember[] };
  const candidates: Candidate[] = [];
  if (isBinaryOutcomes(o.outcomes)) {
    const { status, body } = await apiJson(e.fetch, api, `/markets?q=${q}`);
    if (status !== 200 || !Array.isArray(body?.markets)) throw new E2eMarketError(`GET /markets?q= answered ${status}`);
    for (const m of body.markets) {
      if (!ours(m) || m.groupId != null || m.oracleType !== "OPERATOR") continue;
      try {
        candidates.push({ slug: m.slug, title: m.title, kind: "binary", createdAt: Date.parse(m.createdAt) || 0, members: [memberFrom(m)] });
      } catch {
        /* a malformed row is never reused */
      }
    }
  } else {
    const want = o.outcomes.map((l) => l.trim().toLowerCase()).sort().join("\n");
    const { status, body } = await apiJson(e.fetch, api, `/market-groups?q=${q}`);
    if (status !== 200 || !Array.isArray(body?.groups)) throw new E2eMarketError(`GET /market-groups?q= answered ${status}`);
    for (const g of body.groups) {
      if (!ours(g) || !Array.isArray(g.markets)) continue;
      const ms = [...g.markets].sort((a, b) => (a?.sortOrder ?? 0) - (b?.sortOrder ?? 0));
      // Every member must qualify like a binary market does: OPEN, e2e, operator-resolved
      // (resolveE2eMarket can't resolve a UMA one), and open for trading long enough.
      if (
        ms.length === 0 ||
        ms.some(
          (m) =>
            m?.status !== "OPEN" ||
            !isE2eSlug(m?.slug) ||
            typeof m?.groupLabel !== "string" ||
            m?.oracleType !== "OPERATOR" ||
            !openLongEnough(m?.closesAt),
        )
      ) {
        continue;
      }
      if (ms.map((m) => m.groupLabel.trim().toLowerCase()).sort().join("\n") !== want) continue;
      try {
        candidates.push({ slug: g.slug, title: g.title, kind: "group", createdAt: Date.parse(g.createdAt) || 0, members: ms.map(memberFrom) });
      } catch {
        /* a malformed row is never reused */
      }
    }
  }
  candidates.sort((a, b) => b.createdAt - a.createdAt);
  for (const c of candidates) {
    let registeredOn: E2eMarket["registeredOn"];
    try {
      registeredOn = await checkRegistration(e.readRegistry, o.exchanges, c.members, o.requireB);
    } catch {
      continue; // not registered where it must be: look further, or create a new one
    }
    return { slug: c.slug, kind: c.kind, title: c.title, jobId: null, reused: true, members: c.members, exchanges: o.exchanges, registeredOn };
  }
  return null;
}

/// Creates an operator-resolved e2e market through `POST /market-groups`, waits for its
/// CREATE_GROUP job, and checks the registry on A and (when known) B for every member. With
/// `reuse`, returns a qualifying existing market instead. Runs the fork guard and the API's
/// /config check before anything that makes the API sign.
export async function createE2eMarket(opts: CreateE2eMarketOptions): Promise<E2eMarket> {
  const api = apiBase(opts.api);
  const rpc = opts.rpc ?? DEFAULT_FORK_RPC;
  const outcomes = opts.outcomes ?? ["Yes", "No"];
  const cleanTag = cleanE2eTag(opts.tag);
  const e = edges(opts.deps, rpc);
  await e.assertFork(rpc);
  const conf = await assertApiOnFork(api, opts.deps);

  const title = e2eTitle(opts.tag, new Date(e.now()));
  const expected = slugifyLikeApi(title);
  if (!isE2eSlug(expected)) throw new E2eMarketError(`title ${JSON.stringify(title)} would not slugify to an e2e slug`);
  const exchanges = opts.exchanges ?? exchangesFromConfig(conf);
  const requireB = opts.requireErc1271 ?? exchanges.erc1271 !== null;
  if (requireB && !exchanges.erc1271) throw new E2eMarketError("requireErc1271 is set, but no ERC-1271 exchange is known (run deploy-smart-wallets.ts)");

  if (opts.reuse) {
    const found = await findReusable(e, api, { cleanTag, outcomes, exchanges, requireB });
    if (found) return found;
  }

  const created = await apiJson(e.fetch, api, "/market-groups", {
    method: "POST",
    body: {
      title,
      category: opts.category ?? "Tech & Science",
      description: "Smart-wallets e2e test market (spec §8 item 8). Safe to ignore.",
      outcomes: outcomes.map((label) => ({ label })),
      liquidityPerOutcome: opts.liquidityPerOutcome ?? 100,
      closesAt: (opts.closesAt ?? new Date(e.now() + 7 * 24 * 3600_000)).toISOString(),
      creatorIndex: 0,
      oracleType: "OPERATOR",
    },
  });
  if (created.status !== 202) {
    throw new E2eMarketError(`POST /market-groups answered ${created.status}: ${JSON.stringify(created.body)?.slice(0, 300)}`);
  }
  const { jobId, slug, kind } = created.body as { jobId: string; slug: string; kind: "binary" | "group" };
  // The API may have added -2, -3…; it must still be an e2e slug.
  assertE2eSlug(slug, "created slug");

  const job = await waitForJob(jobId, { api, timeoutMs: opts.timeoutMs, deps: opts.deps });
  const memberSlugs: string[] = Array.isArray(job.result?.markets) ? job.result.markets : [];
  if (memberSlugs.length === 0) throw new E2eMarketError(`CREATE_GROUP ${jobId} confirmed without any market`);

  const members: E2eMarketMember[] = [];
  for (const s of memberSlugs) {
    assertE2eSlug(s, "member slug");
    const { status, body } = await apiJson(e.fetch, api, `/markets/${encodeURIComponent(s)}`);
    if (status !== 200) throw new E2eMarketError(`GET /markets/${s} answered ${status}`);
    members.push(memberFrom(body));
  }

  const registeredOn = await checkRegistration(e.readRegistry, exchanges, members, requireB);
  return { slug, kind, title, jobId, reused: false, members, exchanges, registeredOn };
}

export interface ResolveE2eMarketOptions {
  /// A binary e2e market's slug, or a group's slug together with `winnerSlug`.
  slug: string;
  /// Binary only.
  outcome?: "Yes" | "No";
  /// Group only: the member slug that wins.
  winnerSlug?: string;
  api?: string;
  /// The RPC the fork guard checks (default http://127.0.0.1:8545).
  rpc?: string;
  timeoutMs?: number;
  /// Wait for the on-chain RESOLVE job (default true).
  wait?: boolean;
  deps?: E2eDeps;
}

/// Resolves an e2e market as the operator (#0) and waits for its RESOLVE job. Refuses any
/// slug without the `e2e-sw-` prefix, then runs the fork guard and the API's /config check,
/// all before the resolve request (which makes the API send reportPayouts on-chain).
export async function resolveE2eMarket(opts: ResolveE2eMarketOptions): Promise<{ jobId: string; job: JobRow | null }> {
  assertE2eSlug(opts.slug);
  const isGroup = opts.winnerSlug !== undefined;
  if (isGroup) {
    assertE2eSlug(opts.winnerSlug, "winnerSlug");
    if (opts.outcome !== undefined) throw new E2eMarketError("give either outcome (binary) or winnerSlug (group), not both");
  } else if (opts.outcome !== "Yes" && opts.outcome !== "No") {
    throw new E2eMarketError("outcome must be Yes or No for a binary market");
  }
  const api = apiBase(opts.api);
  const rpc = opts.rpc ?? DEFAULT_FORK_RPC;
  const e = edges(opts.deps, rpc);
  await e.assertFork(rpc);
  await assertApiOnFork(api, opts.deps);

  const res = isGroup
    ? await apiJson(e.fetch, api, `/market-groups/${encodeURIComponent(opts.slug)}/resolve`, {
        method: "POST",
        body: { winnerSlug: opts.winnerSlug, accountIndex: 0 },
      })
    : await apiJson(e.fetch, api, `/markets/${encodeURIComponent(opts.slug)}/resolve`, {
        method: "POST",
        body: { outcome: opts.outcome, accountIndex: 0 },
      });
  if (res.status !== 200 || typeof res.body?.jobId !== "string") {
    throw new E2eMarketError(`resolve ${opts.slug} answered ${res.status}: ${JSON.stringify(res.body)?.slice(0, 300)}`);
  }
  const job = opts.wait === false ? null : await waitForJob(res.body.jobId, { api, timeoutMs: opts.timeoutMs, deps: opts.deps });
  return { jobId: res.body.jobId, job };
}

// ── Self-test (offline: stubbed API and registry) ───────────────────────────

async function selfTest(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const check = (ok: boolean, label: string) => {
    if (ok) passed++;
    else failed++;
    console.log(`${ok ? "ok  " : "FAIL"}  ${label}`);
  };
  const throwsE2e = async (fn: () => unknown, re: RegExp) => {
    try {
      await fn();
      return false;
    } catch (err) {
      return err instanceof E2eMarketError && re.test(err.message);
    }
  };

  // slugify parity with group-create.ts.
  check(slugifyLikeApi("Will ETH close above $10,000 in 2026?") === "will-eth-close-above-10-000-in-2026", "slugify: punctuation");
  check(slugifyLikeApi("  --Hello__World--  ") === "hello-world", "slugify: trims dashes");
  check(slugifyLikeApi("!!!") === "market", "slugify: empty → market");
  check(slugifyLikeApi("x".repeat(80)).length === 60, "slugify: 60 characters");

  const now = new Date(Date.UTC(2026, 11, 2, 8, 0, 0));
  const t = e2eTitle("Safe", now);
  check(slugifyLikeApi(t) === `e2e-sw-safe-${now.getTime().toString(36)}`, `e2eTitle → ${slugifyLikeApi(t)}`);
  check(t.length >= 8, "e2eTitle passes the API's 8-character minimum");
  check(slugifyLikeApi(e2eTitle("four maker / B", now)).startsWith("e2e-sw-four-maker-b-"), "e2eTitle cleans the tag");
  check(isE2eSlug(slugifyLikeApi(e2eTitle("x".repeat(100), now))), "a long tag still gives an e2e slug");
  check(await throwsE2e(() => e2eTitle("!!!", now), /no \[a-z0-9\]/), "e2eTitle refuses an empty tag");

  // The guard on slugs: jay's markets (WP0 snapshot) and look-alikes are refused.
  for (const s of ["eth-above-10k-2026", "fed-rate-below-3-dec-2026", "e2e-swx-1", "e2e-sw", "e2e-sw-", "E2E-SW-a", "x-e2e-sw-a", "e2e-sw-a/../b", "", null]) {
    check(!isE2eSlug(s) && (await throwsE2e(() => assertE2eSlug(s), /refusing/)), `refuse slug ${JSON.stringify(s)}`);
  }
  for (const s of ["e2e-sw-safe-mimb7x40", "e2e-sw-4337-abc-2", "e2e-sw-group-x-yes"]) check(isE2eSlug(s), `accept slug ${s}`);

  // A stub API: /config, POST /market-groups → 202, /jobs → RUNNING then CONFIRMED,
  // /markets/:slug → row, and the ?q= listings for reuse.
  const A = getAddress("0x5CDb61BbEB1251637811776Dc336df5ae6893cE6");
  const B = getAddress("0x00000000000000000000000000000000000000b2");
  const cid = `0x${"11".repeat(32)}` as Hex;
  const qid = `0x${"22".repeat(32)}` as Hex;
  const FORK_CONF = { chainId: 11155111, rpcUrl: "http://127.0.0.1:8545" };
  type Reg = Map<string, readonly [bigint, Hex]>;
  const makeApi = (o: {
    createStatus?: number;
    slug?: string;
    jobStatuses?: string[];
    registry: Reg;
    configHasExchanges?: boolean;
    config?: Record<string, unknown>;
    markets?: unknown[];
    groups?: unknown[];
  }) => {
    const calls: { method: string; path: string; body: any }[] = [];
    let polls = 0;
    const slug = o.slug ?? "e2e-sw-safe-abc";
    const f = (async (url: string, init?: RequestInit) => {
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
      if (path === "/config") {
        if (o.config) return json(200, o.config);
        return json(200, o.configHasExchanges === false ? { ...FORK_CONF, exchange: A } : { ...FORK_CONF, exchange: A, exchanges: { legacy: A, erc1271: B } });
      }
      if (method === "GET" && path.startsWith("/markets?q=")) return json(200, { markets: o.markets ?? [], count: (o.markets ?? []).length });
      if (method === "GET" && path.startsWith("/market-groups?q=")) return json(200, { groups: o.groups ?? [], count: (o.groups ?? []).length });
      if (method === "POST" && path === "/market-groups") {
        if ((o.createStatus ?? 202) !== 202) return json(o.createStatus!, { error: "nope" });
        return json(202, { jobId: "job1", kind: "binary", slug, status: "CREATING" });
      }
      if (path === "/jobs/job1") {
        const st = (o.jobStatuses ?? ["RUNNING", "CONFIRMED"])[Math.min(polls++, (o.jobStatuses ?? ["RUNNING", "CONFIRMED"]).length - 1)];
        return json(200, { id: "job1", type: "CREATE_GROUP", status: st, attempts: 1, result: st === "CONFIRMED" ? { slug, kind: "binary", markets: [slug] } : st === "FAILED" ? { error: "boom" } : null });
      }
      if (path === `/markets/${slug}`) {
        return json(200, { slug, groupLabel: null, questionId: qid, conditionId: cid, yesTokenId: "101", noTokenId: "202" });
      }
      if (method === "POST" && /\/resolve$/.test(path)) return json(200, { jobId: "job2" });
      if (path === "/jobs/job2") return json(200, { id: "job2", type: "RESOLVE", status: "CONFIRMED", attempts: 1, result: {} });
      return json(404, { error: "not found" });
    }) as typeof fetch;
    return { f, calls };
  };
  const register = (reg: Reg, ex: Address, yes: bigint, no: bigint) => {
    reg.set(`${ex}:${yes}`, [no, cid]);
    reg.set(`${ex}:${no}`, [yes, cid]);
    return reg;
  };
  const regBoth = (): Reg => register(register(new Map(), A, 101n, 202n), B, 101n, 202n);
  const depsFor = (f: typeof fetch, registry: Reg): E2eDeps => ({
    fetch: f,
    readRegistry: async (ex, id) => registry.get(`${ex}:${id}`) ?? [0n, `0x${"00".repeat(32)}` as Hex],
    assertFork: async () => undefined,
    sleep: async () => undefined,
    now: () => now.getTime(),
  });
  const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === "POST").length;

  {
    const reg = regBoth();
    const { f, calls } = makeApi({ registry: reg });
    const m = await createE2eMarket({ tag: "safe", deps: depsFor(f, reg) });
    const post = calls.find((c) => c.method === "POST" && c.path === "/market-groups");
    check(
      m.slug === "e2e-sw-safe-abc" && m.members.length === 1 && m.members[0].yesTokenId === 101n && m.registeredOn.erc1271 === true && m.reused === false && m.jobId === "job1",
      "create: binary market, registered on A and B",
    );
    check(post?.body.oracleType === "OPERATOR" && post?.body.creatorIndex === 0 && slugifyLikeApi(post?.body.title).startsWith(E2E_SLUG_PREFIX), "create: operator-resolved, e2e title");
    check(JSON.stringify(post?.body.outcomes) === JSON.stringify([{ label: "Yes" }, { label: "No" }]), "create: Yes/No by default");
    check(calls[0]?.path === "/config" && calls.findIndex((c) => c.method === "POST") > 0, "create: GET /config comes before the POST");
    check(!calls.some((c) => c.path.includes("?q=")), "create: without reuse, no lookup");
  }
  {
    const reg = regBoth();
    reg.delete(`${B}:202`);
    const { f } = makeApi({ registry: reg });
    check(await throwsE2e(() => createE2eMarket({ tag: "safe", deps: depsFor(f, reg) }), /not registered on exchange B.*WP9b/), "create: missing B registration is an error");
    const m = await createE2eMarket({ tag: "safe", requireErc1271: false, deps: depsFor(f, reg) });
    check(m.registeredOn.erc1271 === false, "create: requireErc1271 false reports B as unregistered");
  }
  {
    const reg = regBoth();
    reg.set(`${A}:101`, [999n, cid]);
    const { f } = makeApi({ registry: reg });
    check(await throwsE2e(() => createE2eMarket({ tag: "safe", deps: depsFor(f, reg) }), /exchange A.*registered as \(999/), "create: wrong complement on A is an error");
  }
  {
    const reg = regBoth();
    const { f } = makeApi({ registry: reg, jobStatuses: ["PENDING", "FAILED"] });
    check(await throwsE2e(() => createE2eMarket({ tag: "safe", deps: depsFor(f, reg) }), /FAILED/), "create: a FAILED job throws");
  }
  {
    const reg = regBoth();
    const { f } = makeApi({ registry: reg, jobStatuses: ["RUNNING"] });
    let t0 = now.getTime();
    const deps = { ...depsFor(f, reg), now: () => (t0 += 1_000) };
    check(await throwsE2e(() => createE2eMarket({ tag: "safe", timeoutMs: 5_000, deps }), /still RUNNING/), "create: a stuck job times out");
  }
  {
    const reg = regBoth();
    const { f } = makeApi({ registry: reg, slug: "will-eth-close-above-10k" });
    check(await throwsE2e(() => createE2eMarket({ tag: "safe", deps: depsFor(f, reg) }), /refusing created slug/), "create: a non-e2e slug from the API is refused");
  }
  {
    const reg = regBoth();
    const { f } = makeApi({ registry: reg, configHasExchanges: false });
    const m = await createE2eMarket({ tag: "safe", deps: depsFor(f, reg) });
    check(m.exchanges.erc1271 === null && m.registeredOn.erc1271 === null, "create: an API without exchanges{} → A only");
    check(await throwsE2e(() => createE2eMarket({ tag: "safe", requireErc1271: true, deps: depsFor(f, reg) }), /no ERC-1271 exchange/), "create: requireErc1271 without B is an error");
  }

  // ── Guards: a guard failure sends no request that makes the API sign.
  {
    let guarded = false;
    const reg = regBoth();
    const { f, calls } = makeApi({ registry: reg });
    const deps = {
      ...depsFor(f, reg),
      assertFork: async () => {
        guarded = true;
        throw new Error("not the fork");
      },
    };
    let threw = false;
    try {
      await createE2eMarket({ tag: "safe", deps });
    } catch {
      threw = true;
    }
    check(guarded && threw && calls.length === 0, "create: the fork guard runs first, stops it, and sends zero requests");
  }
  for (const [label, config] of [
    ["chainId 1", { ...FORK_CONF, chainId: 1, exchange: A }],
    ["a remote rpcUrl", { ...FORK_CONF, rpcUrl: "https://sepolia.example/v3/KEY", exchange: A }],
    ["a '#@' rpcUrl", { ...FORK_CONF, rpcUrl: "http://evil.com#@127.0.0.1:8545", exchange: A }],
    ["no chainId/rpcUrl (old API)", { exchange: A }],
  ] as const) {
    const reg = regBoth();
    const { f, calls } = makeApi({ registry: reg, config });
    const refused = await throwsE2e(() => createE2eMarket({ tag: "safe", reuse: true, deps: depsFor(f, reg) }), /refusing: the API's \/config/);
    check(refused && calls.length === 1 && calls[0].path === "/config" && posts(calls) === 0, `create: API /config with ${label} refused after GET /config only`);
  }
  {
    const reg = regBoth();
    const { f, calls } = makeApi({ registry: reg });
    let guarded = false;
    const deps = { ...depsFor(f, reg), assertFork: async () => void (guarded = true) };
    const bad = await throwsE2e(() => createE2eMarket({ tag: "safe", api: "http://api.verex.example", deps }), /bare loopback/);
    check(bad && !guarded && calls.length === 0, "create: a non-loopback API URL is refused before the guard and any request");
  }
  {
    const reg = regBoth();
    const { f, calls } = makeApi({ registry: reg });
    check(await throwsE2e(() => resolveE2eMarket({ slug: "eth-above-10k-2026", outcome: "Yes", deps: depsFor(f, reg) }), /refusing slug/) && calls.length === 0, "resolve: jay's market refused with no request");
    check(
      (await throwsE2e(() => resolveE2eMarket({ slug: "e2e-sw-g-1", winnerSlug: "kr-world-cup-quarterfinals-2026", deps: depsFor(f, reg) }), /refusing winnerSlug/)) && calls.length === 0,
      "resolve: a non-e2e winner refused with no request",
    );
    check(await throwsE2e(() => resolveE2eMarket({ slug: "e2e-sw-g-1", deps: depsFor(f, reg) }), /outcome must be Yes or No/) && calls.length === 0, "resolve: no outcome refused with no request");
    const r = await resolveE2eMarket({ slug: "e2e-sw-safe-abc", outcome: "Yes", deps: depsFor(f, reg) });
    const post = calls.find((c) => c.method === "POST");
    check(r.jobId === "job2" && r.job?.status === "CONFIRMED" && post?.path === "/markets/e2e-sw-safe-abc/resolve" && post.body.accountIndex === 0, "resolve: binary → /markets/:slug/resolve, waits for RESOLVE");
    check(calls[0]?.path === "/config" && calls.indexOf(post!) > 0, "resolve: GET /config comes before the POST");
    const g = await resolveE2eMarket({ slug: "e2e-sw-g-1", winnerSlug: "e2e-sw-g-1-a", deps: depsFor(f, reg) });
    check(g.jobId === "job2" && calls.some((c) => c.path === "/market-groups/e2e-sw-g-1/resolve" && c.body.winnerSlug === "e2e-sw-g-1-a"), "resolve: group → /market-groups/:slug/resolve");
  }
  {
    const reg = regBoth();
    const { f, calls } = makeApi({ registry: reg });
    const seen: string[] = [];
    const deps = {
      ...depsFor(f, reg),
      assertFork: async (rpc: string) => {
        seen.push(rpc);
        throw new Error("not the fork");
      },
    };
    let threw = false;
    try {
      await resolveE2eMarket({ slug: "e2e-sw-safe-abc", outcome: "No", rpc: "http://localhost:8545", deps });
    } catch {
      threw = true;
    }
    check(threw && seen.join() === "http://localhost:8545" && calls.length === 0, "resolve: the fork guard runs on opts.rpc and a failure sends zero requests");
  }
  {
    const reg = regBoth();
    const { f, calls } = makeApi({ registry: reg, config: { chainId: 1, rpcUrl: "http://127.0.0.1:8545", exchange: A } });
    const refused = await throwsE2e(() => resolveE2eMarket({ slug: "e2e-sw-safe-abc", outcome: "Yes", deps: depsFor(f, reg) }), /refusing: the API's \/config\.chainId/);
    check(refused && calls.length === 1 && posts(calls) === 0, "resolve: an API off the fork is refused, no POST");
  }

  // ── reuse: the newest qualifying OPEN e2e-sw-<tag>-* market; otherwise create.
  const day = 24 * 3600_000;
  const iso = (ms: number) => new Date(now.getTime() + ms).toISOString();
  const row = (slug: string, title: string, yes: number, extra: Record<string, unknown> = {}) => ({
    slug,
    title,
    status: "OPEN",
    groupId: null,
    oracleType: "OPERATOR",
    closesAt: iso(7 * day),
    createdAt: iso(-day),
    questionId: qid,
    conditionId: cid,
    yesTokenId: String(yes),
    noTokenId: String(yes + 1),
    ...extra,
  });
  {
    const reg = regBoth();
    for (const y of [301n, 401n, 501n, 601n, 701n, 801n, 901n]) register(reg, A, y, y + 1n);
    for (const y of [301n, 401n, 501n, 701n, 801n, 901n]) register(reg, B, y, y + 1n); // 601 only on A
    const markets = [
      row("e2e-sw-safe-aaa", "e2e-sw safe aaa", 301, { createdAt: iso(-3 * day) }),
      row("e2e-sw-safe-bbb-2", "e2e-sw safe bbb", 401, { createdAt: iso(-2 * day) }), // ← the pick
      row("e2e-sw-safe-ccc", "e2e-sw safe ccc", 501, { status: "RESOLVED", createdAt: iso(-60_000) }),
      row("e2e-sw-safe-x-ddd", "e2e-sw safe-x ddd", 701, { createdAt: iso(-60_000) }), // another tag
      row("e2e-sw-safe-eee", "e2e-sw safe eee", 801, { closesAt: iso(10 * 60_000), createdAt: iso(-60_000) }), // closes too soon
      row("e2e-sw-safe-fff", "e2e-sw safe fff", 601, { createdAt: iso(-60_000) }), // not on B
      row("e2e-sw-safe-ggg-yes", "e2e-sw safe ggg — Yes", 901, { groupId: "g1", createdAt: iso(-60_000) }), // group member
      row("e2e-sw-safe-hhh", "e2e-sw safe hhh", 901, { oracleType: "UMA", createdAt: iso(-60_000) }),
      row("eth-above-10k-2026", "e2e-sw safe iii", 901, { createdAt: iso(-60_000) }), // not an e2e slug
      { ...row("e2e-sw-safe-jjj", "e2e-sw safe jjj", 901, { createdAt: iso(-60_000) }), conditionId: "0x12" }, // malformed
    ];
    const { f, calls } = makeApi({ registry: reg, markets });
    const m = await createE2eMarket({ tag: "safe", reuse: true, deps: depsFor(f, reg) });
    check(
      m.reused && m.slug === "e2e-sw-safe-bbb-2" && m.jobId === null && m.kind === "binary" && m.members[0].yesTokenId === 401n && m.registeredOn.erc1271 === true,
      `reuse: picks the newest qualifying OPEN market (${m.slug})`,
    );
    check(posts(calls) === 0 && calls.some((c) => c.path === `/markets?q=${encodeURIComponent("e2e-sw safe ")}`), "reuse: found → nothing POSTed (the API signs nothing)");
    const lax = await createE2eMarket({ tag: "safe", reuse: true, requireErc1271: false, deps: depsFor(f, reg) });
    check(lax.reused && lax.slug === "e2e-sw-safe-fff" && lax.registeredOn.erc1271 === false, "reuse: requireErc1271 false also accepts an A-only market");
    const fresh = await createE2eMarket({ tag: "safe", deps: depsFor(f, reg) });
    check(!fresh.reused && posts(calls) === 1, "reuse off (the default) still creates");
  }
  {
    const reg = regBoth();
    const markets = [row("e2e-sw-safe-ccc", "e2e-sw safe ccc", 501, { status: "RESOLVED" })];
    const { f, calls } = makeApi({ registry: reg, markets });
    const m = await createE2eMarket({ tag: "safe", reuse: true, deps: depsFor(f, reg) });
    check(!m.reused && m.slug === "e2e-sw-safe-abc" && posts(calls) === 1, "reuse: nothing qualifies → creates one");
  }
  {
    const reg = regBoth();
    for (const y of [1001n, 1003n, 1005n, 1101n, 1103n]) register(register(reg, A, y, y + 1n), B, y, y + 1n);
    const member = (slug: string, label: string, yes: number, i: number, extra: Record<string, unknown> = {}) => ({
      ...row(slug, `e2e-sw four ggg — ${label}`, yes),
      oracleType: "OPERATOR",
      groupId: "g1",
      groupLabel: label,
      sortOrder: i,
      ...extra,
    });
    for (const y of [1201n, 1203n, 1205n, 1301n, 1303n, 1305n, 1401n, 1403n, 1405n]) register(register(reg, A, y, y + 1n), B, y, y + 1n);
    // Newer groups with the same outcomes, each disqualified by ONE member (all registered on A and B).
    const spoiled = (slug: string, minutesAgo: number, bad: Record<string, unknown>, base: number) => ({
      slug,
      title: slug.replace("e2e-sw-four-", "e2e-sw four "),
      status: "OPEN",
      closesAt: iso(7 * day),
      createdAt: iso(-minutesAgo * 60_000),
      markets: [member(`${slug}-a`, "A", base, 0), member(`${slug}-b`, "B", base + 2, 1, bad), member(`${slug}-c`, "C", base + 4, 2)],
    });
    const groups = [
      spoiled("e2e-sw-four-uma", 1, { oracleType: "UMA" }, 1201), // a UMA member: resolveE2eMarket would fail mid-test
      spoiled("e2e-sw-four-soon", 2, { closesAt: iso(10 * 60_000) }, 1301), // a member that closes too soon
      spoiled("e2e-sw-four-noclose", 3, { closesAt: null }, 1401), // a member with no close time
      {
        slug: "e2e-sw-four-ggg",
        title: "e2e-sw four ggg",
        status: "OPEN",
        closesAt: iso(7 * day),
        createdAt: iso(-day),
        markets: [member("e2e-sw-four-ggg-c", "C", 1005, 2), member("e2e-sw-four-ggg-a", "A", 1001, 0), member("e2e-sw-four-ggg-b", "B", 1003, 1)],
      },
      {
        slug: "e2e-sw-four-hhh",
        title: "e2e-sw four hhh",
        status: "OPEN",
        closesAt: iso(7 * day),
        createdAt: iso(-60_000),
        markets: [member("e2e-sw-four-hhh-a", "A", 1101, 0), member("e2e-sw-four-hhh-b", "B", 1103, 1)], // other outcomes
      },
    ];
    const { f, calls } = makeApi({ registry: reg, groups });
    const m = await createE2eMarket({ tag: "four", outcomes: ["A", "B", "C"], reuse: true, deps: depsFor(f, reg) });
    check(
      m.reused && m.kind === "group" && m.slug === "e2e-sw-four-ggg" && m.members.map((x) => x.label).join() === "A,B,C" && posts(calls) === 0,
      "reuse: a group with the same outcomes, members in sortOrder; newer groups with a UMA member, a member closing too soon or one with no close time are skipped",
    );
    // Only the spoiled groups: nothing qualifies, so it creates.
    const onlySpoiled = makeApi({ registry: reg, groups: groups.slice(0, 3) });
    const m2 = await createE2eMarket({ tag: "four", outcomes: ["A", "B", "C"], reuse: true, deps: depsFor(onlySpoiled.f, reg) });
    check(!m2.reused && posts(onlySpoiled.calls) === 1, "reuse: a group whose only candidates have a UMA (or closing) member → creates a new one");
    const umaOnly = makeApi({ registry: reg, groups: groups.slice(0, 1) });
    const m3 = await createE2eMarket({ tag: "four", outcomes: ["A", "B", "C"], reuse: true, deps: depsFor(umaOnly.f, reg) });
    check(!m3.reused && m3.slug !== "e2e-sw-four-uma", "reuse: an e2e group with a UMA member is never returned");
  }

  console.log(`e2e-market.ts self-test: ${passed} passed, ${failed} failed`);
  return failed;
}

if (require.main === module) {
  if (process.argv[2] === "--self-test") {
    selfTest().then(
      (n) => process.exit(n === 0 ? 0 : 1),
      (e) => {
        console.error(e);
        process.exit(1);
      },
    );
  } else if (process.argv[2] === "--ensure" && process.argv[3]) {
    // For e2e drivers outside this package (the Jayverse Wallet's P5 test, WP14): an OPEN
    // e2e-sw-<tag> binary market, reused when one qualifies, else created (same guards as the
    // library calls). Prints one JSON line on stdout; bigints as decimal strings.
    const flag = (name: string) => {
      const i = process.argv.indexOf(name);
      return i > 3 ? process.argv[i + 1] : undefined;
    };
    createE2eMarket({ tag: process.argv[3], reuse: true, api: flag("--api"), rpc: flag("--rpc") }).then(
      (m) => {
        const members = m.members.map((x) => ({ ...x, yesTokenId: x.yesTokenId.toString(), noTokenId: x.noTokenId.toString() }));
        console.log(JSON.stringify({ slug: m.slug, kind: m.kind, reused: m.reused, jobId: m.jobId, members }));
        process.exit(0);
      },
      (e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
      },
    );
  } else {
    console.error(
      "e2e-market.ts is a library for the e2e scripts. Run it directly only with --self-test, or --ensure <tag> [--api URL] [--rpc URL].",
    );
    process.exit(2);
  }
}
