// Signs the fixed order of golden-order.json with the package under test. Shared with the Jayverse site, whose
// copy of this package has to give the same two signatures.
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { signCancelOrder } from "@verex/sdk";

export async function signGolden(signing, golden) {
  const account = privateKeyToAccount(golden.privateKey);
  // A local account signs in this process; the closed port proves that nothing is sent.
  const walletClient = createWalletClient({ account, transport: http("http://127.0.0.1:9") });
  const signer = { walletClient, domain: golden.domain };
  const built = signing.buildLimitOrder({
    ...golden.terms,
    maker: account.address,
    signer: account.address,
    signatureType: 0,
    nonce: BigInt(golden.nonce),
  });
  const order = await signing.signLimitOrder(signer, { ...built, salt: BigInt(golden.salt) });
  const cancelSignature = await signCancelOrder(
    { orderId: golden.cancel.orderId, deadline: BigInt(golden.cancel.deadline) },
    golden.domain,
    walletClient,
  );
  return { orderSignature: order.signature, cancelSignature, order };
}
