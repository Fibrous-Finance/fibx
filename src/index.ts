#!/usr/bin/env node

import { createRequire } from "node:module";
import { run } from "./cli.js";
import { cleanUp } from "./lib/cleanup.js";

declare const FIBX_VERSION: string;

const version =
	typeof FIBX_VERSION !== "undefined"
		? FIBX_VERSION
		: (createRequire(import.meta.url)("../package.json") as { version: string }).version;

// The shell's convention, 128 plus the signal's number. This used to be 0, so
// `fibx trade … && next` went on after a trade that had been killed.
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

// `fibx tokens | head` closes the pipe early, and `2>&1 | head` both. That is no
// reason to die in the middle of a transaction.
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

await run(process.argv.slice(2), version);
// A socket that is still connecting cannot be closed, and would hold the process for minutes.
if (await cleanUp()) setTimeout(() => process.exit(), 1_000).unref();
