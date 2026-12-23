/**
 * `--no-color` and https://no-color.org, for everything FibX prints with.
 *
 * The results, the help, the prompts and the spinner come from libraries that
 * each read the environment for themselves, some of them once, as they load. So
 * this has to be the first import there is. FORCE_COLOR is what all of them obey,
 * and what would otherwise win over the flag.
 */
if (process.env.NO_COLOR || process.argv.includes("--no-color")) process.env.FORCE_COLOR = "0";
