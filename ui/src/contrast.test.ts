import { describe, expect, it } from "vitest";

type Colour = [number, number, number];

// Vitest empties an imported stylesheet, so this reads the file. Not a static
// import: the widget is compiled without Node's types.
const fs = "node:fs";
const { readFileSync } = (await import(fs)) as {
	readFileSync: (path: URL, encoding: "utf-8") => string;
};
const css = readFileSync(new URL("./tokens.css", import.meta.url), "utf-8");

/** The `--name: r g b` tokens of one rule. */
function tokens(selector: string): Record<string, Colour> {
	const body = css.slice(css.indexOf(`${selector} {`)).split("}", 1)[0]!;
	return Object.fromEntries(
		[...body.matchAll(/--([\w-]+): (\d+) (\d+) (\d+);/g)].map(([, name, ...rgb]) => [
			name,
			rgb.map(Number) as Colour,
		])
	);
}
const LIGHT = tokens(":root");
const DARK = { ...LIGHT, ...tokens(":root.dark") };

/** WCAG 2.2's contrast ratio. */
function contrast(a: Colour, b: Colour): number {
	const luminance = (colour: Colour) => {
		const [r, g, b] = colour.map((c) => {
			const s = c / 255;
			return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
	};
	const [one, other] = [luminance(a), luminance(b)];
	return (Math.max(one, other) + 0.05) / (Math.min(one, other) + 0.05);
}
const over = (top: Colour, alpha: number, under: Colour) =>
	top.map((c, i) => c * alpha + under[i]! * (1 - alpha)) as Colour;

const WHITE: Colour = [255, 255, 255];
const PAGE = "bg-primary";
const CARD = "bg-secondary";
const BOX = "bg-tertiary";

/** Text, and every surface it is drawn on. `tint` is the wash a pill or a button lays over it. */
const TEXT: { text: string; on: string[]; tint?: [token: string, alpha: number] }[] = [
	{ text: "text-primary", on: [PAGE, CARD, BOX] },
	{ text: "text-secondary", on: [PAGE, BOX] },
	{ text: "text-muted", on: [PAGE, CARD, BOX] },
	{ text: "brand-logo", on: [CARD] },
	{ text: "on-success", on: [CARD, BOX] },
	{ text: "on-warning", on: [CARD, BOX] },
	{ text: "on-error", on: [PAGE, CARD, BOX] },
	{ text: "on-success", on: [CARD], tint: ["status-success", 0.15] },
	{ text: "on-warning", on: [PAGE, CARD], tint: ["status-warning", 0.15] },
	{ text: "on-error", on: [PAGE, CARD], tint: ["status-error", 0.15] },
	// A destructive button under the pointer, and a primary that cannot be pressed.
	{ text: "on-error", on: [CARD], tint: ["status-error", 0.2] },
	{ text: "text-primary", on: [CARD], tint: ["brand-primary", 0.2] },
];

describe.each([
	["light", LIGHT],
	["dark", DARK],
])("the %s theme", (_name, theme) => {
	it.each(TEXT.flatMap(({ text, on, tint }) => on.map((surface) => ({ text, surface, tint }))))(
		"reads $text on $surface $tint at 4.5:1",
		({ text, surface, tint }) => {
			const ground = tint ? over(theme[tint[0]]!, tint[1], theme[surface]!) : theme[surface]!;
			expect(contrast(theme[text]!, ground)).toBeGreaterThanOrEqual(4.5);
		}
	);

	it.each(["brand-primary", "brand-hover"])("reads white on %s at 4.5:1", (button) => {
		expect(contrast(WHITE, theme[button]!)).toBeGreaterThanOrEqual(4.5);
	});

	it("shows its symbols and the focus ring at 3:1", () => {
		for (const [mark, ground] of [
			["bg-primary", "text-secondary"],
			["text-secondary", PAGE],
			["brand-logo", PAGE],
			["brand-logo", CARD],
			["brand-logo", BOX],
		] as const) {
			expect(contrast(theme[mark]!, theme[ground]!)).toBeGreaterThanOrEqual(3);
		}
	});
});
