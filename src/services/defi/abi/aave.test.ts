import { describe, expect, it } from "vitest";
import { encodeErrorResult, RawContractError } from "viem";
import { SUPPORTED_CHAINS } from "../../chain/constants.js";
import { simulationError } from "../../chain/revert.js";
import { POOL_ABI } from "./aave.js";

const refusals = POOL_ABI.flatMap((item) => (item.type === "error" ? [item.name] : []));

describe("what Aave refuses with", () => {
	// Five of these arrived undecoded, and read "check parameters and balance".
	it.each(refusals)("%s is put into words", (errorName) => {
		const data = encodeErrorResult({ abi: POOL_ABI, errorName });

		const error = simulationError(new RawContractError({ data }), SUPPORTED_CHAINS.base);

		expect(error.details).toEqual({ revert: errorName });
		expect(error.message).not.toContain(errorName);
		expect(error.message).toMatch(/^[A-Z].*\.$/);
	});
});
