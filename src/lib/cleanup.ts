type Task = () => Promise<void>;

const tasks: Task[] = [];

/**
 * Registers what has to be closed for the process to end by itself. Whoever
 * opens a connection registers it, so the exit path loads nothing the run did
 * not use.
 */
export function atEnd(task: Task): void {
	tasks.push(task);
}

/** Closes all of it. True when there was any. */
export async function cleanUp(): Promise<boolean> {
	const pending = tasks.splice(0);
	await Promise.allSettled(pending.map((task) => task()));
	return pending.length > 0;
}
