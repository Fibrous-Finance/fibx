import { expect, it } from "vitest";
import { CHAINS, defaultTerms } from "./chains.js";

// Not a static import: TypeScript would follow it into sources that need Node's
// types, which the widget must not come to rely on.
const constants = "../../src/services/chain/constants.js";
const { SUPPORTED_CHAINS } = (await import(constants)) as {
	SUPPORTED_CHAINS: Record<string, { name: string; nativeSymbol: string; nativeReserve: string }>;
};

// The widget carries its own copy, and a wrong reserve is a swap that fails.
it("offers the server's chains, with the server's coins and reserves", () => {
	const server = Object.values(SUPPORTED_CHAINS).map(({ name, nativeSymbol, nativeReserve }) => [
		name,
		{ symbol: nativeSymbol, reserve: nativeReserve },
	]);
	expect(Object.entries(CHAINS).map(([name, { native }]) => [name, native])).toEqual(server);
});

it("starts an empty form on the chain's own coin", () => {
	expect(defaultTerms("hyperevm")).toEqual({
		from: "HYPE",
		to: "USDC",
		amount: "",
		slippage: 0.5,
	});
});
