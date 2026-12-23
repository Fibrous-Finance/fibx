import {
	executeAave,
	STEP_LABEL,
	type AaveAction,
	type AaveProgress,
} from "../../services/defi/aave.js";
import { describeMarkets, describeOutcome, describePosition } from "../../services/defi/json.js";
import { getAaveMarkets } from "../../services/defi/markets.js";
import { getOwnAavePosition } from "../../services/defi/position.js";
import type { ToolContext } from "../tools/as-tool.js";

export async function handleGetAaveStatus() {
	const { wallet, position } = await getOwnAavePosition();
	return describePosition(wallet, position);
}

export async function handleGetAaveMarkets() {
	const markets = describeMarkets(await getAaveMarkets());
	return { chain: "base", marketCount: markets.length, markets };
}

export interface AaveActionArgs {
	action: AaveAction;
	amount: string;
	token: string;
	/** Never another one: the tool's schema refuses it, where it used to be dropped unread. */
	chain?: "base";
	accept_risk?: boolean;
	simulate?: boolean;
}

export async function handleAaveAction(args: AaveActionArgs, context?: ToolContext) {
	const outcome = await executeAave({
		action: args.action,
		amount: args.amount,
		token: args.token,
		acceptRisk: args.accept_risk,
		simulate: args.simulate,
		signal: context?.signal,
		onProgress: (event) => context?.report(describeProgress(event)),
	});
	return describeOutcome(outcome);
}

function describeProgress(event: AaveProgress): string {
	switch (event.stage) {
		case "reading":
			return "Reading the Aave market and the position";
		case "checking":
			return "Checking every transaction before the first is signed";
		case "signing":
			return `Asking for the ${STEP_LABEL[event.step].toLowerCase()} to be signed`;
		case "sent":
			return `${STEP_LABEL[event.step]} sent (${event.hash}), waiting for it to confirm`;
	}
}
