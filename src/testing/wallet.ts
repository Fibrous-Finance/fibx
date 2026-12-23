import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { paths } from "../lib/config.js";
import { clearSession, saveSession, type Session } from "../services/auth/session.js";

// Everything below overwrites or deletes the wallet at this path. setup.ts moves it
// to a temporary directory; anywhere else, it is somebody's real one.
if (!paths.config.startsWith(tmpdir())) throw new Error(`Not a test directory: ${paths.config}`);

/** A key everybody has (Anvil's second account), so nobody keeps money on it. */
export const WALLET_KEY: Hex = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
export const WALLET: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
export const PASSPHRASE = "correct horse battery staple";
/**
 * WALLET_KEY under PASSPHRASE, as every version through 0.10 stored it. Never to be
 * regenerated: what cannot open this cannot open the key of whoever upgrades.
 */
export const HASHED_KEY =
	"9240859db0ac6fd379b2bfe553b61ad76a3be504bcc9492f6187b80e041176eafa0af53460dcca599e74d2cc0339110fc54dd0a9d5dd32ec0aec00e861cf9918ad39925960ad7855511e65a8b13e765ca4b78905b4713eeca1a3c40069a8";
export const FRIEND: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

/** Signs in with the imported key, in the test's own config directory. */
export function importTestKey(overrides: Partial<Session> = {}): void {
	saveSession({
		walletAddress: WALLET,
		createdAt: "2026-12-01T00:00:00.000Z",
		type: "private-key",
		privateKey: WALLET_KEY,
		...overrides,
	});
}

/**
 * Signs in with a key nothing else has used, for a test that looks at nonces:
 * what the signer remembers about an account outlives a single test.
 */
export function importFreshKey(): Address {
	const privateKey = generatePrivateKey();
	const { address } = privateKeyToAccount(privateKey);
	importTestKey({ walletAddress: address, privateKey });
	return address;
}

/** Back to a machine that has never run FibX. */
export function resetMachine(): void {
	clearSession();
	rmSync(paths.config, { recursive: true, force: true });
	rmSync(paths.cache, { recursive: true, force: true });
}
