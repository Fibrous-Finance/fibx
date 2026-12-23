import { z } from "zod";
import { CHAIN_NAMES } from "../../services/chain/constants.js";
import { DEFAULT_SLIPPAGE } from "../../lib/config.js";
import {
	MAX_SLIPPAGE_PERCENT,
	MIN_SLIPPAGE_PERCENT,
	slippageSchema,
} from "../../lib/validation.js";

/** The arguments tools share, so each means the same everywhere it appears. */

export const ChainEnum = z.enum(CHAIN_NAMES);

export const ChainInput = ChainEnum.default("base").describe("The chain to work on");

export const AmountInput = z
	.string()
	.max(100)
	.describe("Whole tokens as a plain decimal, like '0.1' or '100'. No commas, no $");

export const TokenInput = z
	.string()
	.max(100)
	.describe("Symbol or address. list_tokens has the ones each chain supports");

export const SimulateInput = z
	.boolean()
	.optional()
	.describe("true checks and prices the transaction without sending it");

/**
 * Bounded here because the model calls these tools directly. The bound itself
 * lives in lib/validation.ts and is shared with the CLI's `--slippage` — see
 * the comment there for why nothing downstream can catch a bad value.
 */
export const SlippageInput = slippageSchema
	.default(DEFAULT_SLIPPAGE)
	.describe(
		`Percent the price may still move before the swap reverts, ${MIN_SLIPPAGE_PERCENT} to ${MAX_SLIPPAGE_PERCENT}`
	);
