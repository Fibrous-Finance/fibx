import {
	isAddressEqual,
	parseTransaction,
	recoverTransactionAddress,
	serializeTransaction,
	toHex,
	type Address,
	type Hex,
	type TransactionSerializableEIP1559,
	type TransactionSerializedEIP1559,
} from "viem";
import { apiSignTransaction } from "../api/client.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";

interface PrivyWallet {
	token: string;
	walletId: string;
	address: Address;
}

/**
 * Has fibx-server sign a transaction with the user's Privy wallet, and checks
 * that what came back is that transaction, signed by that wallet. The policy
 * approved the request; only this comparison makes it approve the signature.
 */
export async function signWithPrivy(
	tx: TransactionSerializableEIP1559,
	{ token, walletId, address }: PrivyWallet
): Promise<Hex> {
	const { signedTransaction } = await apiSignTransaction(
		walletId,
		{
			type: 2,
			chain_id: toHex(tx.chainId),
			nonce: toHex(tx.nonce ?? 0),
			...(tx.to ? { to: tx.to } : {}),
			...(tx.data ? { data: tx.data } : {}),
			value: toHex(tx.value ?? 0n),
			gas_limit: toHex(tx.gas ?? 0n),
			max_fee_per_gas: toHex(tx.maxFeePerGas ?? 0n),
			max_priority_fee_per_gas: toHex(tx.maxPriorityFeePerGas ?? 0n),
		},
		token
	);

	const signed = signedTransaction as TransactionSerializedEIP1559;
	if (!(await isSignatureOf(tx, signed, address))) {
		throw new FibxError(
			ErrorCode.PRIVY_ERROR,
			"fibx-server returned a signature for a different transaction. Nothing was sent."
		);
	}
	return signed;
}

/**
 * Our transaction with the returned signature has to give the returned bytes.
 * Compared field by field, a field nobody thought of slips through: one came
 * back with an authorization list, which hands the account to a contract.
 */
async function isSignatureOf(
	tx: TransactionSerializableEIP1559,
	signed: TransactionSerializedEIP1559,
	address: Address
): Promise<boolean> {
	try {
		const { r, s, yParity } = parseTransaction(signed);
		if (!r || !s || yParity === undefined) return false;
		return (
			serializeTransaction(tx, { r, s, yParity }) === signed.toLowerCase() &&
			isAddressEqual(
				await recoverTransactionAddress({ serializedTransaction: signed }),
				address
			)
		);
	} catch {
		return false;
	}
}
