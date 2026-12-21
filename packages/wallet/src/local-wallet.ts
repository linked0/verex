// The Verex wallet: a private key generated in, and kept by, this browser
// (spec dec-02 T9, design A P2 — a 7702 account at the key's own address that
// trades through the relayer and never needs ETH).
//
// Testnet only, by design:
//  · the key sits in plain localStorage under `verex-local-key` — no
//    passphrase, because the option exists only on test networks (the local
//    fork, and the disposable, faucet-funded devnet since P3: spec §9 D11);
//  · the picker offers it only while `/config.localWalletAllowed` (the API
//    sets that on a loopback node and, since P3, on the devnet);
//  · **the key never goes to the API.** Nothing in this module talks to the
//    network. The key leaves storage only to sign (lib/wallet-signing.ts) or
//    to be shown, copied or downloaded by its owner (VerexWalletMenu).
//
// `viem/accounts` (secp256k1) is imported lazily: WalletProvider reaches this
// module on every page, and most visitors never use the Verex wallet.

import type { Address, Hex, PrivateKeyAccount } from "viem";

export const LOCAL_KEY_STORAGE = "verex-local-key";
/// Signed delegations a Verex wallet keeps in this browser (WP11:
/// `verex-local-delegations:<U>:<exchange>`). Forgetting a key drops its own.
export const LOCAL_DELEGATIONS_PREFIX = "verex-local-delegations:";

const KEY_RE = /^(0[xX])?[0-9a-fA-F]{64}$/;

/// A private key as typed or pasted: 64 hex characters, with or without 0x,
/// surrounding whitespace ignored. Returns the canonical lowercase 0x form,
/// or null. Zero is refused here; a value at or above the curve order is
/// refused by `privateKeyToAccount` (see `importLocalKey`).
export function parsePrivateKey(input: string): Hex | null {
  const v = input.trim();
  if (!KEY_RE.test(v)) return null;
  const hex = (v.length === 66 ? v.slice(2) : v).toLowerCase();
  if (/^0+$/.test(hex)) return null;
  return `0x${hex}`;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // storage disabled by the browser
  }
}

/// The stored key, or null when there is none (or it is unreadable).
export function readLocalKey(): Hex | null {
  try {
    const raw = storage()?.getItem(LOCAL_KEY_STORAGE);
    return raw ? parsePrivateKey(raw) : null;
  } catch {
    return null;
  }
}

export const hasLocalKey = () => readLocalKey() !== null;

const accounts = () => import("viem/accounts");

/// The viem account for the stored key — the Verex wallet's signer.
export async function localAccount(): Promise<PrivateKeyAccount | null> {
  const key = readLocalKey();
  if (!key) return null;
  const { privateKeyToAccount } = await accounts();
  try {
    return privateKeyToAccount(key);
  } catch {
    return null; // out of the curve's range: not a usable key
  }
}

/// The Verex wallet's address, derived from the stored key (never stored on its own).
export async function localAddress(): Promise<Address | null> {
  return (await localAccount())?.address ?? null;
}

function writeKey(key: Hex) {
  const s = storage();
  if (!s) throw new Error("this browser blocks site storage, so it can't keep a Verex wallet");
  s.setItem(LOCAL_KEY_STORAGE, key);
  // Read it back: a full or blocked store must not hand out an address whose
  // key is already gone.
  if (readLocalKey() !== key) throw new Error("this browser didn't keep the Verex wallet's key");
}

/// The Verex wallet's address, creating the key first if there is none.
/// Never replaces an existing key.
export async function createLocalWallet(): Promise<Address> {
  const existing = await localAddress();
  if (existing) return existing;
  const { generatePrivateKey, privateKeyToAccount } = await accounts();
  const key = generatePrivateKey();
  writeKey(key);
  return privateKeyToAccount(key).address;
}

export class LocalKeyError extends Error {
  constructor(message = "invalid private key") {
    super(message);
    this.name = "LocalKeyError";
  }
}

/// Store an imported key in place of the current one and return its address.
/// The caller confirms the replacement first (`wallet.importReplaceConfirm`).
/// Throws LocalKeyError for anything that isn't a usable key; the stored key
/// is untouched then.
export async function importLocalKey(input: string): Promise<Address> {
  const key = parsePrivateKey(input);
  if (!key) throw new LocalKeyError();
  const { privateKeyToAccount } = await accounts();
  let address: Address;
  try {
    address = privateKeyToAccount(key).address;
  } catch {
    throw new LocalKeyError();
  }
  const previous = await localAddress();
  writeKey(key);
  if (previous && previous.toLowerCase() !== address.toLowerCase()) dropDelegations(previous);
  return address;
}

/// Delete the key, and the delegations that wallet signed, from this browser.
export async function forgetLocalKey(): Promise<void> {
  const previous = await localAddress();
  try {
    storage()?.removeItem(LOCAL_KEY_STORAGE);
  } catch {
    // Storage disabled: there was nothing stored to forget.
  }
  if (previous) dropDelegations(previous);
}

function dropDelegations(address: Address) {
  const s = storage();
  if (!s) return;
  const prefix = `${LOCAL_DELEGATIONS_PREFIX}${address}:`.toLowerCase();
  try {
    const doomed: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k && k.toLowerCase().startsWith(prefix)) doomed.push(k);
    }
    for (const k of doomed) s.removeItem(k);
  } catch {
    // Best effort: a stale delegation is useless without its key anyway.
  }
}

// ── Export (owner only) ────────────────────────────────────────────────────

/// The key, to show to its owner on an explicit "show private key".
export const revealLocalKey = (): Hex | null => readLocalKey();

/// Copy the key to the clipboard. False when there is no key or the
/// clipboard refused (permission-gated, or plain http on some browsers).
export async function copyLocalKey(): Promise<boolean> {
  const key = readLocalKey();
  if (!key) return false;
  try {
    await navigator.clipboard.writeText(key);
    return true;
  } catch {
    return false;
  }
}

/// The text of a downloaded key file. Says what the key is for, so a file
/// found later isn't mistaken for a real wallet.
export function keyFileText(address: Address, key: Hex): string {
  return [
    "Verex wallet — a TEST key for the local Sepolia fork. Never put real funds on it.",
    `address: ${address}`,
    `privateKey: ${key}`,
    "",
  ].join("\n");
}

/// Save the key as a text file. False when there is no key.
export async function downloadLocalKey(): Promise<boolean> {
  const key = readLocalKey();
  const address = await localAddress();
  if (!key || !address) return false;
  const url = URL.createObjectURL(new Blob([keyFileText(address, key)], { type: "text/plain" }));
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = `verex-wallet-${address}.txt`;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
  return true;
}
