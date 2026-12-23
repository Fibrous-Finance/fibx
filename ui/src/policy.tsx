import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { App } from "@modelcontextprotocol/ext-apps";
import { CHAINS } from "./chains.js";
import { ErrorDetails } from "./error-details.js";
import { explainError, type Explained } from "./errors.js";
import { useFocusNext } from "./focus.js";
import { callAsPerson, callJson } from "./rpc.js";
import { ruleName, RULES, type RuleKind } from "./rules.js";
import type { PolicyState } from "./types.js";

export function PolicySection({
	app,
	initial,
	isReplay,
	isOnlyBound,
	chain,
	refusals,
	writesDisabled,
	announce,
}: {
	app: App;
	initial: PolicyState;
	/** `initial` is from an earlier visit. */
	isReplay: boolean;
	/** On an imported key nothing but this policy limits what is signed. */
	isOnlyBound: boolean;
	/** What a new rule starts from. */
	chain: string;
	/** How many times the policy has refused a swap. Each one opens the section, also after it was closed. */
	refusals: number;
	/** A swap is under way, and its bounds must not change beneath it. Reading them is fine. */
	writesDisabled: boolean;
	announce: (text: string) => void;
}) {
	const [isOpen, setIsOpen] = useState(false);
	const [policy, setPolicy] = useState(isReplay ? null : initial);
	const [pending, setPending] = useState<string | null>(null);
	const [error, setError] = useState<Explained | null>(null);
	// Asked for in place: sandboxed frames run without `allow-modals`, where
	// `window.confirm()` answers false and shows nothing.
	const [confirmingWipe, setConfirmingWipe] = useState(false);

	const root = useRef<HTMLDivElement>(null);
	const toggle = useRef<HTMLButtonElement>(null);
	const focusOn = useFocusNext(root);
	const newestLoad = useRef(0);
	const isWriting = useRef(false);
	const wasWriting = useRef(false);

	async function load() {
		const request = ++newestLoad.current;
		try {
			const next = await callJson<PolicyState>(app, "get_policy");
			if (request !== newestLoad.current) return;
			setPolicy(next);
			setError(null);
		} catch (e) {
			if (request === newestLoad.current) setError(explainError(e));
		}
	}

	useEffect(() => {
		if (isReplay) void load();
	}, []);
	useEffect(() => {
		if (refusals > 0) setIsOpen(true);
	}, [refusals]);
	// The CLI edits the same file, so what was read when the card opened is not
	// what is there when someone looks. And a swap uses up a daily limit.
	useEffect(() => {
		if (isOpen && !writesDisabled) void load();
	}, [isOpen, refusals, writesDisabled]);

	async function write(
		label: string,
		name: "set_policy_rule" | "clear_policy_rule",
		args: Record<string, unknown>
	): Promise<boolean> {
		if (writesDisabled || isWriting.current) return false;
		isWriting.current = true;
		setPending(label);
		setError(null);
		announce(label);
		let failure: Explained | null = null;
		try {
			await callAsPerson(app, name, args);
		} catch (e) {
			failure = explainError(e);
		}
		// Read back either way: a call that timed out may have written, and the
		// policy on screen must be the one that will be enforced.
		await load();
		if (failure) setError(failure);
		else announce("The policy is updated.");
		isWriting.current = false;
		wasWriting.current = true;
		setPending(null);
		return failure === null;
	}

	// Removing a rule removes the button that was pressed.
	useLayoutEffect(() => {
		if (!wasWriting.current) return;
		wasWriting.current = false;
		if (document.activeElement === document.body) {
			toggle.current?.focus({ preventScroll: true });
		}
	});

	const isBusy = pending !== null;

	return (
		<div class="card" ref={root}>
			{/* One row, closed: the name, the state, and the arrow. The whole
			    row is the button — it reaches into the card's padding, so any
			    click on the closed card opens it. */}
			<button
				ref={toggle}
				class="bare policy-row"
				data-action="toggle-policy"
				aria-expanded={isOpen}
				onClick={() => setIsOpen(!isOpen)}
			>
				<span>Signing policy</span>
				{policy?.state === "active" && <span class="pill ok">active</span>}
				{policy?.state === "absent" && (
					<span class={`pill ${isOnlyBound ? "warn" : ""}`}>none set</span>
				)}
				{policy?.state === "unreadable" && <span class="pill err">unreadable</span>}
				<span class="chev" aria-hidden="true">
					<svg width="14" height="14" viewBox="0 0 24 24" fill="none">
						<path
							d="M6 9l6 6 6-6"
							stroke="currentColor"
							stroke-width="2.2"
							stroke-linecap="round"
							stroke-linejoin="round"
						/>
					</svg>
				</span>
			</button>

			{isOpen && policy && (
				<>
					{policy.state === "unreadable" && (
						<p class="error" role="alert">
							{policy.message} <span class="mono">{policy.path}</span>
						</p>
					)}
					{policy.state === "absent" && (
						<p class="muted">
							{policy.message}
							{isOnlyBound &&
								" On an imported key, a policy is the only limit there can be."}
						</p>
					)}

					{policy.state === "active" && (
						<ul class="rules">
							{policy.lines.map(({ rule, values, used }) => (
								<li key={rule} class="rule">
									<span class="mono rule-name">{rule}</span>
									<button
										class="ghost"
										aria-label={`Remove ${rule}`}
										disabled={writesDisabled}
										aria-disabled={isBusy}
										onClick={() =>
											void write(`Removing ${rule}…`, "clear_policy_rule", {
												rule,
											})
										}
									>
										Remove
									</button>
									<span class="mono rule-values">
										{values.map((value, i) => (
											<span key={i}>{value}</span>
										))}
									</span>
									{used !== undefined && (
										<span class="muted">{used} used in the last 24 hours</span>
									)}
								</li>
							))}
						</ul>
					)}

					{policy.state !== "unreadable" && (
						<RuleForm
							chain={chain}
							disabled={writesDisabled}
							pending={pending}
							onSet={(rule, value) =>
								write(`Setting ${rule}…`, "set_policy_rule", { rule, value })
							}
						/>
					)}

					{policy.state !== "absent" && (
						<div class="row">
							{confirmingWipe ? (
								<>
									<span class="muted" id="wipe">
										Remove the whole policy? Nothing will limit signing
										afterwards.
									</span>
									{/* `danger` on the one that destroys it, and not on Keep. */}
									<button
										class="ghost danger"
										data-action="wipe-confirm"
										aria-describedby="wipe"
										disabled={writesDisabled}
										aria-disabled={isBusy}
										onClick={() => {
											setConfirmingWipe(false);
											focusOn("wipe");
											void write(
												"Removing the policy…",
												"clear_policy_rule",
												{ all: true }
											);
										}}
									>
										Remove
									</button>
									<button
										class="ghost"
										data-action="wipe-keep"
										aria-describedby="wipe"
										onClick={() => {
											setConfirmingWipe(false);
											focusOn("wipe");
										}}
									>
										Keep
									</button>
								</>
							) : (
								<button
									class="ghost danger"
									data-action="wipe"
									disabled={writesDisabled}
									aria-disabled={isBusy}
									onClick={() => {
										if (isBusy) return;
										setConfirmingWipe(true);
										focusOn("wipe-keep");
									}}
								>
									Remove whole policy
								</button>
							)}
						</div>
					)}
				</>
			)}
			{/* Closed too when nothing was read: the row above has no state to show. */}
			{(isOpen || !policy) && error && <ErrorDetails explained={error} />}
		</div>
	);
}

function RuleForm({
	chain,
	disabled,
	pending,
	onSet,
}: {
	chain: string;
	disabled: boolean;
	/** The write under way, if any. */
	pending: string | null;
	/** True once the rule is in the policy. */
	onSet: (rule: string, value: string) => Promise<boolean>;
}) {
	const [kind, setKind] = useState<RuleKind>("maxValue");
	/** Follows the card's chain until one is chosen here. */
	const [chosenChain, setChosenChain] = useState<string | null>(null);
	const [token, setToken] = useState("");
	const [value, setValue] = useState("");
	const tokenField = useRef<HTMLInputElement>(null);
	const valueField = useRef<HTMLInputElement>(null);

	const on = chosenChain ?? chain;
	const { per, bounds, example } = RULES[kind];
	const isBusy = pending !== null;

	return (
		<form
			class="rule-form"
			onSubmit={(e) => {
				e.preventDefault();
				if (per === "token" && !token.trim()) return tokenField.current?.focus();
				if (!value.trim()) return valueField.current?.focus();
				void onSet(ruleName(kind, on, token.trim()), value.trim()).then((isSet) => {
					if (isSet) setValue("");
				});
			}}
		>
			<div class="row">
				<span class="select">
					<select
						class="field"
						aria-label="Rule"
						aria-describedby="rule-bounds"
						disabled={disabled || isBusy}
						value={kind}
						onChange={(e) => {
							setKind(e.currentTarget.value as RuleKind);
							setValue("");
						}}
					>
						{Object.keys(RULES).map((name) => (
							<option value={name} key={name}>
								{name}
							</option>
						))}
					</select>
				</span>
				{per !== "wallet" && (
					<span class="select">
						<select
							class="field"
							aria-label="Chain of the rule"
							disabled={disabled || isBusy}
							value={on}
							onChange={(e) => setChosenChain(e.currentTarget.value)}
						>
							{Object.entries(CHAINS).map(([name, { label }]) => (
								<option value={name} key={name}>
									{label}
								</option>
							))}
						</select>
					</span>
				)}
			</div>
			<p class="muted" id="rule-bounds">
				{bounds(CHAINS[on].native.symbol)}
			</p>
			<div class="row">
				{per === "token" && (
					<input
						ref={tokenField}
						class="field mono"
						aria-label="Token, by symbol or address"
						placeholder="USDC"
						autocomplete="off"
						disabled={disabled}
						readOnly={isBusy}
						value={token}
						onInput={(e) => setToken(e.currentTarget.value)}
					/>
				)}
				<input
					ref={valueField}
					class="field mono"
					{...(kind === "expiry"
						? ({ type: "date" } as const)
						: ({ type: "text" } as const))}
					aria-label="Value"
					aria-describedby="rule-bounds"
					placeholder={example}
					autocomplete="off"
					disabled={disabled}
					readOnly={isBusy}
					value={value}
					onInput={(e) => setValue(e.currentTarget.value)}
				/>
				<button type="submit" disabled={disabled} aria-disabled={isBusy}>
					{pending ?? "Set"}
				</button>
			</div>
		</form>
	);
}
