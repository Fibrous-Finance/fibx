/**
 * Runs work one piece at a time per key, in the order it was asked for. Models
 * call tools in parallel, and two that read the same state before either has
 * changed it undo each other.
 */
export function createQueue(): <T>(key: string, work: () => Promise<T>) => Promise<T> {
	const last = new Map<string, Promise<unknown>>();
	return (key, work) => {
		const turn = (last.get(key) ?? Promise.resolve()).then(work, work);
		last.set(key, turn);
		return turn;
	};
}
