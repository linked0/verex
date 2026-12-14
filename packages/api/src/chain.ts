// Chain plumbing shared by the seed script and the trading routes.
//
// Demo-wallet model: users are deterministic mnemonic accounts (index
// 1..9); account 0 is the operator (deployer, manual oracle, exchange
// operator, and MM inventory holder). The server holds these keys because
// this is a demo — the production path (real wallets, session keys) is the
// S7 AA work.
//
// Local dev (default, no env vars set) uses anvil's well-known public
// mnemonic/chain — fine, it's an ephemeral local chain with no adversaries.
// Any real chain (VEREX_CHAIN_ID != 31337) must supply VEREX_DEMO_MNEMONIC
// (a *private* mnemonic nobody else knows — anvil's default is famous, so
// reusing it on a public chain would let anyone derive the same keys) and
// should supply VEREX_OPERATOR_KEY for the operator specifically.
//
// Account derivation and viem client construction live in @verex/sdk
// (packages/sdk/src/chain.ts) — this file just resolves the env vars into
// an explicit AccountConfig and adds the API-specific bits (the ChainConfig
// DB row / loadChain() below). packages/cli builds its own separate,
// deliberately env-insensitive AccountConfig for the same SDK functions.
//
// Smart wallets (docs/tasks/details/dec-02-smart-wallets-spec.md §2.6): the
// ctx also carries exchange B (ERC-1271), which of A/B is active, the Safe
// factory and the paymaster, plus `exchangeFor`/`exchangeReader` for the
// exchange a given order was signed for, and the relayer's wallet client.

import { createHash } from "node:crypto";
import {
  createWalletClient,
  getAddress,
  http,
  isAddress,
  type Chain,
  type Hex,
  type HttpTransport,
  type PrivateKeyAccount,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import {
  ANVIL_MNEMONIC,
  CHAINS,
  account as sdkAccount,
  accountAddress as sdkAccountAddress,
  makePublicClient as sdkMakePublicClient,
  makeWalletClient as sdkMakeWalletClient,
  createCTClient,
  createExchangeClient,
  createJusdClient,
  createUmaAdapterClient,
  createUmaOracleClient,
  isSameAddress,
  type AccountConfig,
  type Address,
  type CTClient,
  type ExchangeClient,
  type UmaAdapterClient,
  type UmaOracleClient,
  type JusdClient,
} from "@verex/sdk";
import { prisma } from "./db";

export { ANVIL_MNEMONIC };

export const RPC_URL = process.env.VEREX_RPC_URL ?? "http://127.0.0.1:8545";
export const CHAIN_ID = Number(process.env.VEREX_CHAIN_ID ?? 31337);
const CHAIN = CHAINS[CHAIN_ID] ?? CHAINS[31337]!;

/// RPC 가 이 컴퓨터를 가리키는가.
///
/// **왜 chainId 로는 안 되나.** Sepolia 포크(`anvil --fork-url … --chain-id 11155111`)는
/// 남의 체인 id 를 그대로 보고한다 — 그게 지갑과 표준 컨트랙트 주소를 쓰기 위한
/// 전제이기도 하다. 그래서 "31337 이 아니면 실 네트워크"라는 판정은 포크에서 거짓이 된다.
///
/// **왜 RPC 주소로는 되나.** 127.0.0.1 뒤에 있는 것은 무엇을 주장하든 이 컴퓨터다.
/// 아래 가드들이 지키려는 것은 "체인 이름"이 아니라 **적대자가 존재하는가**이고,
/// loopback 노드에는 없다. 파싱 실패는 remote 로 본다 — 애매하면 닫는 쪽.
export function isLoopbackRpc(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "0.0.0.0";
  } catch {
    return false;
  }
}

/// 이 프로세스가 붙은 노드가 로컬인가. 포크도 포함된다.
export const IS_LOCAL_NODE = isLoopbackRpc(RPC_URL);

/// Jayverse devnet(313370)인가.
///
/// 이 가드가 지키려는 것은 "적대자가 존재하는가"이고, devnet 은 애매한 중간에 있다:
/// **원격이고 공개**라 loopback 가드는 통과하지 못하지만, 동시에 **우리가 매시간
/// 날려버릴 수 있는 일회용 체인**이고 ETH 는 faucet 이 공짜로 나눠준다. 훔칠 가치가
/// 있는 것이 없으므로 demo wallet 에 anvil 의 공개 mnemonic 을 쓰는 것은 허용한다 —
/// devnet 의 seed 가 funding 하는 계정들이 바로 그 mnemonic 에서 나온다.
///
/// 남는 위험은 도난이 아니라 **방해**다: 누구나 그 demo wallet 으로 거래를 낼 수 있다.
/// 그래서 operator(index 0, 시장을 resolve 하는 계정)는 예외로 두지 않는다 —
/// VEREX_OPERATOR_KEY 는 devnet 에서도 따로 지정해야 한다.
export const IS_JAYVERSE_DEVNET = CHAIN_ID === 313370;

/// 스마트 지갑(7702, Safe, 4337)이 쓰는 MetaMask v1.3.0 delegation framework 와
/// EntryPoint v0.7 이 이미 배포돼 있는 체인들.
///
/// Sepolia 포크(11155111)와 Jayverse devnet(313370) 둘 다 Sepolia 의 포크라서
/// 표준 컨트랙트가 **같은 주소에** 있다 (2026-12-14, devnet 에서 smartAccount 블록의
/// 모든 주소를 `cast codesize` 로 읽기 전용 확인). /config 의 `smartAccount` 와 7702
/// 릴레이가 이 집합을 본다. 4337 은 여기와 별개로 loopback 전용이다 (P3 D10).
export const SMART_ACCOUNT_CHAIN_IDS: ReadonlySet<number> = new Set([11155111, 313370]);

/// /config.localWalletAllowed: Verex wallet(키를 브라우저에 두는 지갑, spec T9)을
/// 제안해도 되는가. loopback 노드에서는 늘 그렇고, devnet 에서도 그렇다 (P3 D11) —
/// devnet 은 일회용이고 faucet 으로 채워지니 브라우저 키가 지킬 만한 것을 들고 있지
/// 않다. chainId 0(체인 없음)이면 아니다. `node` 는 테스트용.
export function localWalletAllowed(
  chainId: number,
  node: { local: boolean; devnet: boolean } = { local: IS_LOCAL_NODE, devnet: IS_JAYVERSE_DEVNET },
): boolean {
  return chainId !== 0 && (node.local || node.devnet);
}

// Lazy on purpose: throwing here (rather than at module import) means a
// deploy that never actually calls account(1..9) — e.g. browse-only/
// DB-only mode — still boots. An import-time throw would take down the
// whole API process, including market-browsing requests that never touch
// a demo-wallet account. Passed to the SDK as a thunk (not called here) for
// the same reason — building an operator-key-only config must not force
// this check for calls that never end up needing a mnemonic.
let warnedAnvilMnemonic = false;

function demoMnemonic(): string {
  const mnemonic = process.env.VEREX_DEMO_MNEMONIC;
  if (mnemonic) return mnemonic;
  if (CHAIN_ID !== 31337) {
    // 포크(loopback + 남의 chainId)는 이 가드가 막으려는 상황이 아니다: 키를 도출할
    // 수 있는 상대가 없고, 잔고도 이 프로세스와 함께 사라진다. 다만 **조용히 넘어가지
    // 않는다** — 가드가 안 걸린다고 배우면 진짜 걸려야 할 때 놓친다.
    if (IS_LOCAL_NODE || IS_JAYVERSE_DEVNET) {
      if (!warnedAnvilMnemonic) {
        warnedAnvilMnemonic = true;
        const why = IS_LOCAL_NODE
          ? `${RPC_URL} is loopback`
          : `chain ${CHAIN_ID} is the Jayverse devnet — disposable, faucet-funded, resettable`;
        console.warn(
          `⚠ VEREX_DEMO_MNEMONIC is unset and VEREX_CHAIN_ID=${CHAIN_ID} is not anvil, ` +
            `but ${why} — using anvil's public mnemonic for the demo wallets. ` +
            `On the devnet this is deliberate (the devnet seed funds these exact ` +
            `accounts), but anyone can trade as them: grief risk, not theft risk. ` +
            `Set VEREX_DEMO_MNEMONIC before pointing this at a real chain.`,
        );
      }
      return ANVIL_MNEMONIC;
    }
    throw new Error(
      "VEREX_DEMO_MNEMONIC must be set when VEREX_CHAIN_ID points at a real " +
        "chain — anvil's default mnemonic is public, so anyone could derive " +
        "the same demo-wallet keys.",
    );
  }
  return ANVIL_MNEMONIC;
}

function chainAccounts(): AccountConfig {
  // Secret Manager / heredoc values commonly pick up a trailing newline;
  // privateKeyToAccount throws on anything but exactly 0x + 64 hex chars.
  const operatorKey = process.env.VEREX_OPERATOR_KEY?.trim() as
    | Hex
    | undefined;
  return { rpcUrl: RPC_URL, chain: CHAIN, operatorKey, mnemonic: demoMnemonic };
}

export function account(index: number) {
  return sdkAccount(chainAccounts(), index);
}

export function accountAddress(index: number): Address {
  return sdkAccountAddress(chainAccounts(), index);
}

/// Case-insensitive address compare — DB rows and viem-derived addresses are
/// both checksummed today, but only one of them is guaranteed to be.
export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function makePublicClient(): PublicClient {
  return sdkMakePublicClient(chainAccounts());
}

export function makeWalletClient(index: number): WalletClient {
  return sdkMakeWalletClient(chainAccounts(), index);
}

// ── Relayer (spec T10, T17, §2.6) ───────────────────────────────────────────
//
// The relayer pays the gas for the gasless setups and redeems (7702, Safe,
// 4337 self-relay). Its key is fresh: VEREX_RELAYER_KEY, never the operator's.
//
// 어느 노드에서 켜지나 (relayerNodeRefusal):
//   - loopback 노드(포크 포함): 항상. 키는 <repo>/.env 에 있고
//     scripts/fund-local.sh 가 anvil_setBalance 로 채운다.
//   - Jayverse devnet(313370): VEREX_RELAYER_ON_DEVNET=1 일 때만 (P3). 키는 Secret
//     Manager 에 있고 devnet faucet 이 채운다.
//   - 그 밖의 원격 체인: 절대 아님.
//
// **포크는 되고 실 Sepolia 는 안 되는 이유.** 포크는 실 Sepolia 와 chain id
// 11155111 을 공유한다. 그래서 포크가 loopback 이라는 사실이 곧 가드다 — 릴레이어가
// 서명한 것이 공개 체인을 향할 수 없다.
//
// **devnet 은 되는 이유.** 313370 은 이 devnet 만의 chain id 다. EIP-155 서명도,
// EIP-7702 authorization 도 chain id 에 묶이므로, devnet 에서 릴레이어가 서명한
// 트랜잭션은 Sepolia(11155111)에서 재생될 수 없다. 그리고 devnet 은 언제든 리셋할 수
// 있는 일회용 체인이고 ETH 는 faucet 이 공짜로 준다 — 키가 새도 잃을 것은 devnet
// ETH 뿐이다. 다만 공개 RPC 라 누구나 릴레이어 가스를 태우게 할 수 있으므로 기본은
// 꺼 두고, CORS allowlist 와 소유자별 하루 상한(D4)이 갖춰진 배포에서만 명시적으로
// 켠다.
//
// Never log, echo or return the key. Every message below names the variable
// only (and never the RPC URL, which can carry a provider API key).

export type RelayerWalletClient = WalletClient<HttpTransport, Chain, PrivateKeyAccount>;

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;

/// operatorAddressOnly's last answer, keyed on a SHA-256 digest of its env
/// inputs (the memo never holds a key or mnemonic itself).
let operatorMemo: { inputs: string; address: Address | null } | null = null;

/// The address this process signs operator transactions as (account 0), or
/// null when it can't be derived. Address only: VEREX_OPERATOR_KEY goes
/// through privateKeyToAddress, never into an account object that could sign
/// (spec §8b item 22). Without that key, account 0 is the demo mnemonic's.
///
/// Memoized on VEREX_OPERATOR_KEY and VEREX_DEMO_MNEMONIC (Wave 3F): GET
/// /config and /relayer/status call this through relayerAccount() on every
/// request, and the mnemonic path is PBKDF2 + BIP32. Keyed on the env
/// values, so a change (the in-process T17 test) is picked up at once.
function operatorAddressOnly(): Address | null {
  const inputs = createHash("sha256")
    .update(`${process.env.VEREX_OPERATOR_KEY ?? ""}\0${process.env.VEREX_DEMO_MNEMONIC ?? ""}`)
    .digest("hex");
  if (operatorMemo?.inputs === inputs) return operatorMemo.address;
  let address: Address | null;
  try {
    const key = chainAccounts().operatorKey;
    if (key) address = PRIVATE_KEY_RE.test(key) ? privateKeyToAddress(key) : null;
    else address = accountAddress(0);
  } catch {
    address = null; // no mnemonic on a real chain: there is no account 0 to compare
  }
  operatorMemo = { inputs, address };
  return address;
}

/// 이 노드에서 릴레이어를 켜면 안 되는 이유, 또는 켜도 되면 null (위 섹션 주석).
/// `node` 는 IS_LOCAL_NODE / IS_JAYVERSE_DEVNET 이고, 테스트가 조합을 바꿔 넣을 수
/// 있도록 인자로 받는다. VEREX_RELAYER_ON_DEVNET 은 매 호출마다 읽는다.
export function relayerNodeRefusal(
  node: { local: boolean; devnet: boolean },
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (node.local) return null;
  if (node.devnet) {
    return env.VEREX_RELAYER_ON_DEVNET?.trim() === "1"
      ? null
      : "relayer disabled: this is the Jayverse devnet (313370) and VEREX_RELAYER_ON_DEVNET is not 1";
  }
  return "relayer disabled: VEREX_RPC_URL is not a loopback node (IS_LOCAL_NODE is false) and the chain is not the Jayverse devnet";
}

function relayerAccount(): PrivateKeyAccount {
  const refusal = relayerNodeRefusal({ local: IS_LOCAL_NODE, devnet: IS_JAYVERSE_DEVNET });
  if (refusal) throw new Error(refusal);
  const key = process.env.VEREX_RELAYER_KEY?.trim();
  if (!key) throw new Error("relayer disabled: VEREX_RELAYER_KEY is unset");
  if (!PRIVATE_KEY_RE.test(key)) {
    throw new Error("relayer disabled: VEREX_RELAYER_KEY is not 0x followed by 64 hex characters");
  }
  const acct = privateKeyToAccount(key as Hex);
  // T17: never the operator. Two checks, because either can be missing: the
  // ChainConfig operator as of the last loadChain() (null before the first),
  // and the account-0 address this process itself signs operator txs as.
  const operators = [cached?.operator, operatorAddressOnly()];
  if (operators.some((op) => op && isSameAddress(acct.address, op))) {
    throw new Error("relayer disabled: VEREX_RELAYER_KEY is the operator's key — use a fresh key (spec T17)");
  }
  return acct;
}

/// The relayer's address, or null while it is disabled. For /config and
/// /relayer/status, which must answer either way; the reason is in the error
/// relayerWalletClient() throws.
export function relayerAddress(): Address | null {
  try {
    return relayerAccount().address;
  } catch {
    return null;
  }
}

/// Wallet client for the RELAY lane. Throws unless this API runs against a
/// loopback node (IS_LOCAL_NODE), or the Jayverse devnet with
/// VEREX_RELAYER_ON_DEVNET=1, **and** VEREX_RELAYER_KEY holds a well-formed
/// key that isn't the operator's. Simulation, rate limits and the gas budget
/// are relayer/send.ts's job, not this one's.
export function relayerWalletClient(): RelayerWalletClient {
  return createWalletClient({
    account: relayerAccount(),
    chain: CHAIN,
    transport: http(RPC_URL),
  });
}

// ── ChainConfig → ctx ───────────────────────────────────────────────────────

/// Which exchange matches and settles (spec T3): "legacy" is A, the
/// CTFExchange every pre-existing order was signed for; "erc1271" is B,
/// VerexCTFExchange, which adds signature type 3.
export type ActiveExchangeKind = "legacy" | "erc1271";

/// ChainConfig.activeExchange is plain TEXT with no DB constraint, so it is
/// validated here. Anything other than a usable "erc1271" falls back to
/// "legacy" with a warning instead of throwing: browsing must keep working,
/// and A is where every pre-existing order lives. The ctx then reports the
/// effective kind, so /config never claims an exchange the API isn't using.
function resolveActiveExchange(raw: string, exchange1271Addr: Address | null): ActiveExchangeKind {
  if (raw === "legacy") return "legacy";
  if (raw === "erc1271") {
    if (exchange1271Addr) return "erc1271";
    console.warn(
      `⚠️  ChainConfig.activeExchange is "erc1271" but exchange1271Addr is unset or ` +
        "not an address — using the legacy exchange. " +
        "Run packages/api/scripts/deploy-smart-wallets.ts before flipping.",
    );
    return "legacy";
  }
  console.warn(
    `⚠️  ChainConfig.activeExchange is ${JSON.stringify(raw)}; expected "legacy" or ` +
      `"erc1271" — using the legacy exchange.`,
  );
  return "legacy";
}

/// An optional ChainConfig address column, checksummed (§8 item 19), or null
/// when it is unset or not an address (with a warning, so browsing keeps
/// working). The ctx, `exchangeFor` and `exchangeReader` therefore only ever
/// hand out checksummed addresses or null, whatever case a writer stored.
function optAddr(v: string | null, col: string): Address | null {
  if (!v) return null;
  if (!isAddress(v, { strict: false })) {
    console.warn(`⚠️  ChainConfig.${col} is not an address — treating it as unset`);
    return null;
  }
  return getAddress(v);
}

export interface ChainCtx {
  chainId: number;
  rpcUrl: string;
  jusdAddr: Address;
  ctfAddr: Address;
  /// The **active** exchange (spec T3): A while ChainConfig.activeExchange is
  /// "legacy", B while it is "erc1271". New orders, signed cancels, the book,
  /// matching and /config.exchange all use this one. (ChainConfig.exchangeAddr
  /// itself stays A for good; read `legacyExchangeAddr` for A.)
  exchangeAddr: Address;
  /// Exchange A, the legacy CTFExchange (ChainConfig.exchangeAddr). An Order
  /// row whose `exchange` is null belongs to A.
  legacyExchangeAddr: Address;
  /// Exchange B, VerexCTFExchange (ERC-1271, signature type 3), or null
  /// until deploy-smart-wallets.ts has run on this chain.
  exchange1271Addr: Address | null;
  /// Which of the two `exchangeAddr` is (the effective value; see
  /// resolveActiveExchange).
  activeExchangeKind: ActiveExchangeKind;
  /// VerexSafeFactory F, set on both A and B (spec T4); null means Safe
  /// trading is off here.
  safeFactoryAddr: Address | null;
  /// VerexPaymaster P (VerifyingPaymaster v0.7) behind /aa/paymaster, or null.
  paymasterAddr: Address | null;
  operator: Address;
  /// Null when no UmaCtfAdapter is deployed here — the UMA option is then not
  /// offered at market creation. True on anvil and on any environment that
  /// hasn't run runbook §2b.
  umaAdapterAddr: Address | null;
  /// The oracle behind the adapter, and whether it is the demo mock (a
  /// jury of demo wallets stands in for UMA's DVM). The dispute/vote demo
  /// endpoints refuse to run unless the mock flag is set.
  umaOracleAddr: Address | null;
  umaOracleMock: boolean;
  publicClient: PublicClient;
  /// Clients bound to a wallet — pass the account index (0 = operator).
  ctAs: (index: number) => CTClient;
  /// Bound to the **active** exchange (`exchangeAddr`). Settlement of an
  /// existing order uses `exchangeFor(order.exchange)` instead.
  exchangeAs: (index: number) => ExchangeClient;
  /// Operator-signed client for the exchange an order was signed for
  /// (settlement, cancels, admin). `addr` null/undefined means A, like
  /// `COALESCE(exchange, legacy)` in SQL; the compare is case-insensitive.
  /// Any address other than A or B throws before a wallet is built: the
  /// operator never signs for an exchange ChainConfig doesn't know.
  exchangeFor: (addr?: string | null) => ExchangeClient;
  /// Read-only client (nonces, validateOrder, getSafeAddress, …) for A or B,
  /// resolved like `exchangeFor`. Write methods throw.
  exchangeReader: (addr?: string | null) => ExchangeClient;
  jusdAs: (index: number) => JusdClient;
  /// Bound to a specific adapter address. Defaults to the environment's, but
  /// takes an override because a market must resolve through the adapter it
  /// was CREATED against, which may not be the current one.
  umaAs: (index: number, adapter?: Address) => UmaAdapterClient;
  /// Oracle-side lifecycle (propose/dispute/vote) bound to a wallet.
  umaOracleAs: (index: number) => UmaOracleClient;
}

let cached: ChainCtx | null = null;
/// The ChainConfig columns `cached` was built from, as stored. Compared raw
/// (not against the ctx fields), because the ctx's `exchangeAddr` is the
/// resolved active exchange rather than the column of that name.
let cachedKey: string | null = null;

/// Load the deployed addresses from the ChainConfig row the seed script
/// wrote, and bind viem clients. The ctx is rebuilt whenever the row's
/// addresses change, so a re-seed is picked up without an API restart
/// (a stale ctx makes every fill revert on unregistered token ids). The same
/// goes for the smart-wallet columns and an activeExchange flip.
export async function loadChain(): Promise<ChainCtx> {
  const cfg = await prisma.chainConfig.findUnique({ where: { id: 1 } });
  if (!cfg) {
    throw new Error(
      "ChainConfig missing — run the seed first (pnpm --filter @verex/api seed)",
    );
  }
  const key = JSON.stringify([
    cfg.jusdAddr,
    cfg.ctfAddr,
    cfg.exchangeAddr,
    cfg.umaAdapterAddr,
    cfg.umaOracleAddr,
    cfg.exchange1271Addr,
    cfg.safeFactoryAddr,
    cfg.paymasterAddr,
    cfg.activeExchange,
  ]);
  if (cached && cachedKey === key) {
    return cached;
  }
  const publicClient = makePublicClient();
  // cfg.chainId === 0 is the DB-only/trading-disabled sentinel (no real RPC
  // behind it) — skip the check there, it'd just fail against whatever
  // RPC_URL happens to default to.
  if (cfg.chainId !== 0) {
    const liveChainId = await publicClient.getChainId();
    if (liveChainId !== cfg.chainId) {
      throw new Error(
        `Chain id mismatch: RPC at ${RPC_URL} reports chain ${liveChainId}, ` +
          `but ChainConfig expects ${cfg.chainId} — check VEREX_RPC_URL points ` +
          "at the right network.",
      );
    }
  }
  // The operator recorded at seed time vs the one this process actually signs
  // as. They diverge silently and the symptom is unrecognisable: an operator
  // that never touched this chain has no ETH, so every operator-signed tx dies
  // as `Insufficient funds for gas * price + value` — which reads like a
  // funding problem, not a wrong-key problem (2026-08-27, jay: the faucet).
  //
  // Warn rather than throw: browsing markets never signs anything, and taking
  // the whole API down over a key that only matters for faucet/MM/resolution
  // would turn a broken demo button into a broken site.
  if (cfg.chainId !== 0 && !sameAddress(accountAddress(0), cfg.operator as Address)) {
    console.warn(
      `⚠️  Operator mismatch: this process signs as ${accountAddress(0)}, but ` +
        `ChainConfig was seeded by ${cfg.operator}. Operator-signed actions ` +
        "(faucet, MM inventory, resolution) will fail. Check VEREX_OPERATOR_KEY " +
        "in <repo>/.env — it must be the key that ran the last reset.sh; on anvil, " +
        "leaving it unset derives the operator from the default mnemonic.",
    );
  }

  const legacyExchangeAddr = cfg.exchangeAddr as Address;
  const exchange1271Addr = optAddr(cfg.exchange1271Addr, "exchange1271Addr");
  const activeExchangeKind = resolveActiveExchange(cfg.activeExchange, exchange1271Addr);
  const exchangeAddr =
    activeExchangeKind === "erc1271" && exchange1271Addr ? exchange1271Addr : legacyExchangeAddr;

  /// A or B for `addr` (null/undefined = A), or throw. See ChainCtx.exchangeFor.
  const knownExchange = (addr: string | null | undefined): Address => {
    if (addr === null || addr === undefined) return legacyExchangeAddr;
    if (isSameAddress(addr, legacyExchangeAddr)) return legacyExchangeAddr;
    if (exchange1271Addr && isSameAddress(addr, exchange1271Addr)) return exchange1271Addr;
    throw new Error(
      `exchange ${String(addr)} is neither the legacy exchange ${legacyExchangeAddr} ` +
        `nor the ERC-1271 exchange ${exchange1271Addr ?? "(not deployed)"} in ChainConfig`,
    );
  };

  const ctx: ChainCtx = {
    chainId: cfg.chainId,
    rpcUrl: cfg.rpcUrl,
    jusdAddr: cfg.jusdAddr as Address,
    ctfAddr: cfg.ctfAddr as Address,
    exchangeAddr,
    legacyExchangeAddr,
    exchange1271Addr,
    activeExchangeKind,
    safeFactoryAddr: optAddr(cfg.safeFactoryAddr, "safeFactoryAddr"),
    paymasterAddr: optAddr(cfg.paymasterAddr, "paymasterAddr"),
    operator: cfg.operator as Address,
    umaAdapterAddr: (cfg.umaAdapterAddr as Address | null) ?? null,
    umaOracleAddr: (cfg.umaOracleAddr as Address | null) ?? null,
    umaOracleMock: cfg.umaOracleMock,
    publicClient,
    ctAs: (index) =>
      createCTClient({
        address: cfg.ctfAddr as Address,
        publicClient,
        walletClient: makeWalletClient(index),
      }),
    exchangeAs: (index) =>
      createExchangeClient({
        address: exchangeAddr,
        publicClient,
        walletClient: makeWalletClient(index),
      }),
    exchangeFor: (addr) => {
      const address = knownExchange(addr);
      return createExchangeClient({ address, publicClient, walletClient: makeWalletClient(0) });
    },
    exchangeReader: (addr) =>
      createExchangeClient({ address: knownExchange(addr), publicClient }),
    jusdAs: (index) =>
      createJusdClient({
        address: cfg.jusdAddr as Address,
        publicClient,
        walletClient: makeWalletClient(index),
      }),
    umaAs: (index, adapter) => {
      const address = adapter ?? (cfg.umaAdapterAddr as Address | null);
      if (!address) {
        throw new Error(
          "no UmaCtfAdapter is deployed in this environment — see " +
            "docs/runbooks/deploy.md §2b",
        );
      }
      return createUmaAdapterClient({
        address,
        publicClient,
        walletClient: makeWalletClient(index),
      });
    },
    umaOracleAs: (index) => {
      const address = cfg.umaOracleAddr as Address | null;
      if (!address) {
        throw new Error("no UMA oracle recorded in this environment's ChainConfig");
      }
      return createUmaOracleClient({
        address,
        publicClient,
        walletClient: makeWalletClient(index),
      });
    },
  };
  cached = ctx;
  cachedKey = key;
  return ctx;
}
