import { Argument, type Command } from "commander";
import { CHAIN_NAMES } from "../../services/chain/constants.js";

const SHELLS = ["bash", "zsh", "fish"] as const;
type Shell = (typeof SHELLS)[number];

export const shellArgument = new Argument("<shell>", "Which shell to write it for").choices(SHELLS);

interface Entry {
	/** Words that lead here: "", "trade", "auth import". */
	path: string;
	command: Command;
}

/** Every command as the program defines it, so a new one completes without a change here. */
function entries(command: Command, path = ""): Entry[] {
	return [
		{ path, command },
		...command.commands.flatMap((sub) =>
			[sub.name(), ...sub.aliases()].flatMap((name) => entries(sub, `${path} ${name}`.trim()))
		),
	];
}

const flags = (options: Command["options"]) =>
	options.flatMap(({ short, long }) => [short, long]).filter((f) => f !== undefined);

export function completionScript(program: Command, shell: Shell): string {
	return shell === "fish" ? fishScript(program) : bashScript(program, shell);
}

/**
 * Running compinit twice drops every completion defined since the first time,
 * so it is left alone in a shell that has it.
 */
const ZSH_SETUP = [
	"(( ${+functions[compdef]} )) || { autoload -Uz compinit && compinit -i; }",
	"(( ${+functions[complete]} )) || { autoload -Uz bashcompinit && bashcompinit; }",
];

/**
 * zsh reads the same script through its own bash compatibility layer.
 *
 * It is loaded with eval, because the bash that macOS comes with reads nothing
 * from `source <(…)` and says nothing about it.
 */
function bashScript(program: Command, shell: "bash" | "zsh"): string {
	// Longest first: "auth import" has to be tried before "auth".
	const all = entries(program).sort((a, b) => b.path.length - a.path.length);
	const cases = all.map(({ path, command }) => {
		const words = [...command.commands.map((c) => c.name()), ...flags(command.options)];
		const pattern = path === "" ? "*" : `"${path}"|"${path} "*`;
		return `\t\t${pattern}) words="${words.join(" ")}" ;;`;
	});
	const takingValues = flags(
		all.flatMap(({ command }) => command.options.filter((o) => o.required || o.optional))
	);
	return [
		`# fibx completion for ${shell}. To load it in every shell, add to ~/.${shell}rc:`,
		`#   eval "$(fibx completion ${shell})"`,
		...(shell === "zsh" ? ZSH_SETUP : []),
		"_fibx() {",
		'\tlocal cur="${COMP_WORDS[COMP_CWORD]}" prev="${COMP_WORDS[COMP_CWORD-1]}" line="" words word i',
		'\tif [[ "$prev" == "--chain" || "$prev" == "-c" ]]; then',
		`\t\tCOMPREPLY=($(compgen -W "${CHAIN_NAMES.join(" ")}" -- "$cur"))`,
		"\t\treturn",
		"\tfi",
		"\tfor ((i = 1; i < COMP_CWORD; i++)); do",
		'\t\tword="${COMP_WORDS[i]}"',
		'\t\tcase "$word" in',
		`\t\t\t${[...new Set(takingValues)].join("|")}) ((i++)) ;;`,
		"\t\t\t-*) ;;",
		'\t\t\t*) line="${line:+$line }$word" ;;',
		"\t\tesac",
		"\tdone",
		'\tcase "$line" in',
		...cases,
		"\tesac",
		`\tCOMPREPLY=($(compgen -W "$words ${flags(program.options).join(" ")}" -- "$cur"))`,
		"}",
		"complete -F _fibx fibx",
	].join("\n");
}

function fishScript(program: Command): string {
	const quote = (text: string) => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
	const condition = (path: string, command: Command) => {
		const words = path.split(" ").filter(Boolean);
		if (words.length === 0) return "__fish_use_subcommand";
		const inside = words.map((word) => `__fish_seen_subcommand_from ${word}`).join("; and ");
		const subs = command.commands.map((c) => c.name()).join(" ");
		return subs ? `${inside}; and not __fish_seen_subcommand_from ${subs}` : inside;
	};
	const lines = entries(program).flatMap(({ path, command }) => {
		const when = path === "" ? "" : ` -n ${quote(condition(path, command))}`;
		return [
			...command.commands.map(
				(sub) =>
					`complete -c fibx -n ${quote(condition(path, command))} -a ${sub.name()} -d ${quote(sub.description())}`
			),
			...command.options.map((option) => {
				const short = option.short ? ` -s ${option.short.slice(1)}` : "";
				const long = option.long ? ` -l ${option.long.slice(2)}` : "";
				const values =
					option.long === "--chain"
						? ` -x -a ${quote(CHAIN_NAMES.join(" "))}`
						: option.required
							? " -x"
							: "";
				return `complete -c fibx${when}${short}${long}${values} -d ${quote(option.description)}`;
			}),
		];
	});
	return [
		"# fibx completion for fish. To install it:",
		"#   fibx completion fish > ~/.config/fish/completions/fibx.fish",
		"complete -c fibx -f",
		...lines,
	].join("\n");
}
