import { expect, it } from "vitest";
import { ruleName, RULES, type RuleKind } from "./rules.js";

// Not a static import: TypeScript would follow it into sources that need Node's
// types, which the widget must not come to rely on.
const grammar = "../../src/services/policy/rules.js";
const { parseRule, RULE_HELP } = (await import(grammar)) as {
	parseRule: (rule: string) => { kind: string };
	RULE_HELP: string;
};

const KINDS = Object.keys(RULES) as RuleKind[];

it("offers every rule the policy has, and no other", () => {
	const offered = KINDS.map((kind) => ruleName(kind, "<chain>", "<token>"));
	expect(offered.sort()).toEqual(RULE_HELP.split(/, | or /).sort());
});

it.each(KINDS)("names a %s rule so that the server reads it", (kind) => {
	expect(parseRule(ruleName(kind, "base", "USDC"))).toMatchObject({ kind });
});
