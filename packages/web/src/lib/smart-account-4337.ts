// Moved to packages/wallet, which the Jayverse site shares.
import type { Implementation } from "@metamask/smart-accounts-kit";

export * from "@verex/wallet/smart-account-4337";

/// The kit's name for the one 4337 account Verex derives. Types only: the kit's
/// main entry posts usage analytics, so nothing may load it.
export type HybridImplementation = Implementation.Hybrid;
