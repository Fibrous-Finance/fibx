import { createPairing, endWalletConnectSession } from "../walletconnect/connect.js";
import { replaceSession } from "./replace.js";
import { lostWithSession } from "./session.js";

/**
 * Makes the user's own wallet the session, for `fibx auth connect` and the
 * `connect_wallet` tool. Whoever calls it has asked about an imported key that
 * is there now.
 *
 * `uri` is for the wallet to open. `approved` settles once it has answered; until
 * then, and if the answer is no, the session that was there stays in use.
 */
export async function pairWallet(
	agreed = lostWithSession()
): Promise<{ uri: string; approved: () => Promise<string> }> {
	const { uri, approval } = await createPairing();

	return {
		uri,
		approved: async () => {
			const { topic, address } = await approval();
			try {
				await replaceSession(
					{
						walletAddress: address,
						createdAt: new Date().toISOString(),
						type: "walletconnect",
						wcTopic: topic,
					},
					agreed
				);
			} catch (error) {
				// Nothing here signs with it, so the wallet should not list it.
				await endWalletConnectSession(topic);
				throw error;
			}
			return address;
		},
	};
}
